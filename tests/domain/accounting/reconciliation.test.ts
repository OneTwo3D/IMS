import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import {
  DAILY_BATCH_SPLIT_BRIDGE_AMBIGUOUS,
  ECMASCRIPT_BLANK_PATTERN,
  ASCII_FOLD_EXCEPTION_PARAMETERS,
  COLLATION_PIN,
  MAX_RECONCILIATION_FINDINGS_PER_RUN,
  MAX_VOID_MIRROR_CONTRADICTIONS,
  MAX_UNMIRRORED_SYNC_LOGS,
  RECONCILIATION_ROW_CAP_REACHED,
  RECONCILIATION_TRUNCATION_FINDING_CODES,
  UNMIRRORED_SYNC_LOGS_TRUNCATED,
  VOID_MIRROR_CONTRADICTIONS_TRUNCATED,
  reconciliationTruncations,
  readReconciliationCompleteness,
  collectAccountingReconciliationRows,
  evaluateAccountingReconciliationRows,
  listAccountingReconciliationRuns,
  persistAccountingReconciliationReport,
  reconciliationLookbackDate,
  updateAccountingReconciliationFindingStatus,
  type AccountingReconciliationFinding,
  type AccountingReconciliationReport,
  type AccountingReconciliationRows,
  type AccountingReconciliationTruncation,
} from '@/lib/domain/accounting/reconciliation'
import { MIRRORED_ACCOUNTING_SYNC_TYPES } from '@/lib/domain/accounting/mirrored-sync-types'
import { ledgerStanding } from '@/lib/domain/accounting/ledger-standing'

const A1_DATE = new Date('2026-04-24T10:00:00.000Z')
const A2_DATE = new Date('2026-04-24T11:00:00.000Z')
const B_DATE = new Date('2026-04-25T10:00:00.000Z')

function cleanRows(): AccountingReconciliationRows {
  return {
    salesOrders: [{
      id: 'order-1',
      orderNumber: 'SO-1',
      externalOrderNumber: null,
      status: 'SHIPPED',
      refundStatus: 'NONE',
      revenueDeferredDate: A1_DATE,
      inventoryAllocatedDate: A2_DATE,
    }],
    shipments: [{
      id: 'shipment-1',
      orderId: 'order-1',
      shipmentJournalDate: B_DATE,
    }],
    refunds: [{
      id: 'refund-1',
      orderId: 'order-1',
      creditNoteNumber: 'CN-1',
      accountingCreditNoteId: 'credit-note-1',
      totalBase: '10',
      accountingRetrySyncs: null,
    }],
    syncLogs: [
      {
        id: 'sync-a1',
        connector: 'xero',
        type: 'DAILY_BATCH_REVENUE_DEFERRAL',
        status: 'SYNCED',
        referenceType: 'DailyBatch',
        referenceId: 'A1-2026-04-24',
        externalTransactionId: 'journal-a1',
        // o3d-anu8: NULL is the connector's own writeback. Stated rather than defaulted so a fixture
        // that means to model an OPERATOR-ASSERTED row has to say so.
        settlementBasis: null,
        payload: { date: '2026-04-24' },
      },
      {
        id: 'sync-a2',
        connector: 'xero',
        type: 'DAILY_BATCH_INVENTORY_ALLOC',
        status: 'SYNCED',
        referenceType: 'DailyBatch',
        referenceId: 'A2-2026-04-24',
        externalTransactionId: 'journal-a2',
        // o3d-anu8: NULL is the connector's own writeback. Stated rather than defaulted so a fixture
        // that means to model an OPERATOR-ASSERTED row has to say so.
        settlementBasis: null,
        payload: { date: '2026-04-24' },
      },
      {
        id: 'sync-b',
        connector: 'xero',
        type: 'DAILY_BATCH_GROUP_B',
        status: 'SYNCED',
        referenceType: 'DailyBatch',
        referenceId: 'B-2026-04-25',
        externalTransactionId: 'journal-b',
        // o3d-anu8: NULL is the connector's own writeback. Stated rather than defaulted so a fixture
        // that means to model an OPERATOR-ASSERTED row has to say so.
        settlementBasis: null,
        payload: { date: '2026-04-25' },
      },
      {
        id: 'sync-refund-cogs',
        connector: 'xero',
        type: 'COGS_REVERSAL',
        status: 'SYNCED',
        referenceType: 'SalesOrderRefund',
        referenceId: 'refund-1',
        externalTransactionId: 'journal-refund-cogs',
        // o3d-anu8: NULL is the connector's own writeback. Stated rather than defaulted so a fixture
        // that means to model an OPERATOR-ASSERTED row has to say so.
        settlementBasis: null,
        payload: { _idempotencyKey: 'sales-order-refund:refund-1:cogs-reversal' },
      },
    ],
    accountingEvents: [
      {
        id: 'event-a1',
        type: 'DAILY_BATCH_REVENUE_DEFERRAL',
        sourceEntityType: 'DailyBatch',
        sourceEntityId: 'A1-2026-04-24',
        businessDate: A1_DATE,
        status: 'POSTED',
        idempotencyKey: 'event-a1-key',
        externalSystem: 'xero',
        externalId: 'journal-a1',
      },
      {
        id: 'event-a2',
        type: 'DAILY_BATCH_INVENTORY_ALLOC',
        sourceEntityType: 'DailyBatch',
        sourceEntityId: 'A2-2026-04-24',
        businessDate: A2_DATE,
        status: 'POSTED',
        idempotencyKey: 'event-a2-key',
        externalSystem: 'xero',
        externalId: 'journal-a2',
      },
      {
        id: 'event-b',
        type: 'DAILY_BATCH_GROUP_B',
        sourceEntityType: 'DailyBatch',
        sourceEntityId: 'B-2026-04-25',
        businessDate: B_DATE,
        status: 'POSTED',
        idempotencyKey: 'event-b-key',
        externalSystem: 'xero',
        externalId: 'journal-b',
      },
      {
        id: 'event-refund-cogs',
        type: 'COGS_REVERSAL',
        sourceEntityType: 'SalesOrderRefund',
        sourceEntityId: 'refund-1',
        businessDate: B_DATE,
        status: 'POSTED',
        idempotencyKey: 'event-refund-cogs-key',
        externalSystem: 'xero',
        externalId: 'journal-refund-cogs',
      },
    ],
  }
}

function persistenceClient() {
  const runs: Array<Record<string, unknown>> = []
  const findings: Array<Record<string, unknown>> = []
  let failNextCreateMany = false
  let failNextUpdate = false
  type TestPersistenceClient = {
    $transaction<T>(fn: (tx: TestPersistenceClient) => Promise<T>): Promise<T>
    accountingReconciliationRun: {
      create(args: unknown): Promise<Record<string, unknown>>
      findMany(args: unknown): Promise<Array<Record<string, unknown>>>
    }
    accountingReconciliationFinding: {
      createMany(args: unknown): Promise<{ count: number }>
      findUnique(args: unknown): Promise<Record<string, unknown> | null>
      update(args: unknown): Promise<Record<string, unknown>>
    }
    failNextCreateMany(): void
    failNextUpdate(): void
  }
  const client: TestPersistenceClient = {
    async $transaction<T>(fn: (tx: TestPersistenceClient) => Promise<T>) {
      const runSnapshot = runs.map((entry) => ({ ...entry }))
      const findingSnapshot = findings.map((entry) => ({ ...entry }))
      try {
        return await fn(client)
      } catch (error) {
        runs.splice(0, runs.length, ...runSnapshot)
        findings.splice(0, findings.length, ...findingSnapshot)
        throw error
      }
    },
    accountingReconciliationRun: {
      async create(args: unknown) {
        const data = (args as { data: Record<string, unknown> }).data
        const row = {
          id: `run-${runs.length + 1}`,
          createdAt: new Date('2026-05-17T12:00:00.000Z'),
          ...data,
        }
        runs.push(row)
        return row
      },
      async findMany(args: unknown) {
        const include = (args as { include?: { findings?: unknown; _count?: unknown } }).include
        const findingTake = include?.findings && typeof include.findings === 'object' && 'take' in include.findings
          ? (include.findings as { take?: number }).take
          : undefined
        return [...runs].reverse().map((run) => ({
          ...run,
          ...(include?.findings ? { findings: findings.filter((finding) => finding.runId === run.id).slice(0, findingTake) } : {}),
          ...(include?._count ? { _count: { findings: findings.filter((finding) => finding.runId === run.id).length } } : {}),
        }))
      },
    },
    accountingReconciliationFinding: {
      async createMany(args: unknown) {
        if (failNextCreateMany) {
          failNextCreateMany = false
          throw new Error('createMany failed')
        }
        const data = (args as { data: Array<Record<string, unknown>> }).data
        for (const entry of data) {
          findings.push({
            id: `finding-${findings.length + 1}`,
            createdAt: new Date('2026-05-17T12:00:00.000Z'),
            ...entry,
          })
        }
        return { count: data.length }
      },
      async findUnique(args: unknown) {
        const { where } = args as { where: { id: string } }
        return findings.find((entry) => entry.id === where.id) ?? null
      },
      async update(args: unknown) {
        if (failNextUpdate) {
          failNextUpdate = false
          throw new Error('update failed')
        }
        const { where, data } = args as { where: { id: string }; data: { status: string } }
        const finding = findings.find((entry) => entry.id === where.id)
        if (!finding) throw new Error('Finding not found')
        Object.assign(finding, data)
        return finding
      },
    },
    failNextCreateMany() {
      failNextCreateMany = true
    },
    failNextUpdate() {
      failNextUpdate = true
    },
  }

  return { client, runs, findings }
}

test('clean reconciliation rows produce no findings', () => {
  assert.deepEqual(evaluateAccountingReconciliationRows(cleanRows()), [])
})

test('persisted reconciliation run stores summary counts and findings for later review', async () => {
  const { client, runs, findings } = persistenceClient()
  const report: AccountingReconciliationReport = {
    checkedAt: '2026-05-17T12:00:00.000Z',
    fromDate: '2026-02-16T12:00:00.000Z',
    toDate: '2026-05-17T12:00:00.000Z',
    summary: { total: 2, warning: 1, critical: 1 },
    findings: [
      {
        severity: 'critical',
        code: 'terminal_refunded_order_missing_credit_note_evidence',
        orderId: 'order-1',
        refundId: 'refund-1',
        message: 'Missing credit note',
        details: { status: 'REFUNDED' },
      },
      {
        severity: 'warning',
        code: 'old_sync_log_without_mirrored_event',
        syncLogId: 'sync-1',
        message: 'Missing mirrored event',
        details: { connector: 'xero' },
      },
    ],
  }

  const persisted = await persistAccountingReconciliationReport(report, client as never)

  assert.equal(persisted.persisted, true)
  assert.equal(persisted.runId, 'run-1')
  assert.equal(runs[0].status, 'COMPLETED')
  assert.equal(runs[0].totalCount, 2)
  assert.equal(runs[0].warningCount, 1)
  assert.equal(runs[0].criticalCount, 1)
  assert.equal(findings.length, 2)
  assert.equal(findings[0].runId, 'run-1')
  assert.equal(findings[0].entityType, 'SalesOrderRefund')
  assert.equal(findings[0].entityId, 'refund-1')
  assert.equal(findings[0].status, 'OPEN')
  assert.deepEqual(findings[0].details, { status: 'REFUNDED' })
})

test('persisted reconciliation runs can be listed with finding counts', async () => {
  const { client } = persistenceClient()
  const report: AccountingReconciliationReport = {
    checkedAt: '2026-05-17T12:00:00.000Z',
    fromDate: '2026-02-16T12:00:00.000Z',
    toDate: '2026-05-17T12:00:00.000Z',
    summary: { total: 1, warning: 1, critical: 0 },
    findings: [{
      severity: 'warning',
      code: 'reconciliation_row_cap_reached',
      message: 'Row cap reached',
      details: { dataset: 'salesOrders' },
    }],
  }
  await persistAccountingReconciliationReport(report, client as never)

  const runs = await listAccountingReconciliationRuns(client as never, { limit: 10 })

  assert.equal(runs.length, 1)
  assert.equal(runs[0].id, 'run-1')
  assert.deepEqual(runs[0]._count, { findings: 1 })
})

test('includeFindings run listing caps finding rows per run and keeps total count', async () => {
  const { client } = persistenceClient()
  const report: AccountingReconciliationReport = {
    checkedAt: '2026-05-17T12:00:00.000Z',
    fromDate: '2026-02-16T12:00:00.000Z',
    toDate: '2026-05-17T12:00:00.000Z',
    summary: {
      total: MAX_RECONCILIATION_FINDINGS_PER_RUN + 1,
      warning: MAX_RECONCILIATION_FINDINGS_PER_RUN + 1,
      critical: 0,
    },
    findings: Array.from({ length: MAX_RECONCILIATION_FINDINGS_PER_RUN + 1 }, (_, index) => ({
      severity: 'warning' as const,
      code: 'reconciliation_row_cap_reached',
      message: `Row cap reached ${index}`,
      details: { dataset: 'salesOrders', index },
    })),
  }
  await persistAccountingReconciliationReport(report, client as never)

  const runs = await listAccountingReconciliationRuns(client as never, { limit: 10, includeFindings: true })

  assert.equal(runs[0].findings?.length, MAX_RECONCILIATION_FINDINGS_PER_RUN)
  assert.deepEqual(runs[0]._count, { findings: MAX_RECONCILIATION_FINDINGS_PER_RUN + 1 })
})

test('persisting reconciliation runs rolls back the run when finding writes fail', async () => {
  const { client, runs, findings } = persistenceClient()
  client.failNextCreateMany()

  await assert.rejects(
    () => persistAccountingReconciliationReport({
      checkedAt: '2026-05-17T12:00:00.000Z',
      fromDate: '2026-02-16T12:00:00.000Z',
      toDate: '2026-05-17T12:00:00.000Z',
      summary: { total: 1, warning: 1, critical: 0 },
      findings: [{
        severity: 'warning',
        code: 'old_sync_log_without_mirrored_event',
        syncLogId: 'sync-1',
        message: 'Missing mirrored event',
        details: { connector: 'xero' },
      }],
    }, client as never),
    /createMany failed/,
  )

  assert.equal(runs.length, 0)
  assert.equal(findings.length, 0)
})

test('each persisted reconciliation report creates a distinct audit run', async () => {
  const { client, runs } = persistenceClient()
  const report: AccountingReconciliationReport = {
    checkedAt: '2026-05-17T12:00:00.000Z',
    fromDate: '2026-02-16T12:00:00.000Z',
    toDate: '2026-05-17T12:00:00.000Z',
    summary: { total: 0, warning: 0, critical: 0 },
    findings: [],
  }

  await persistAccountingReconciliationReport(report, client as never)
  await persistAccountingReconciliationReport(report, client as never)

  assert.deepEqual(runs.map((run) => run.id), ['run-1', 'run-2'])
})

test('reconciliation finding status updates accept review states and reject invalid values', async () => {
  const { client, findings } = persistenceClient()
  await persistAccountingReconciliationReport({
    checkedAt: '2026-05-17T12:00:00.000Z',
    fromDate: '2026-02-16T12:00:00.000Z',
    toDate: '2026-05-17T12:00:00.000Z',
    summary: { total: 1, warning: 0, critical: 1 },
    findings: [{
      severity: 'critical',
      code: 'posted_event_without_external_id',
      accountingEventId: 'event-1',
      message: 'Posted event missing external ID',
      details: { type: 'DAILY_BATCH_GROUP_B' },
    }],
  }, client as never)

  const { finding: updated, priorStatus } = await updateAccountingReconciliationFindingStatus(
    'finding-1',
    'accepted',
    'admin-1',
    client as never,
  )

  assert.equal(priorStatus, 'OPEN')
  assert.equal(updated.status, 'ACCEPTED')
  assert.ok(updated.statusUpdatedAt)
  assert.equal(updated.statusUpdatedBy, 'admin-1')
  assert.equal(findings[0].status, 'ACCEPTED')
  await assert.rejects(
    () => updateAccountingReconciliationFindingStatus('finding-1', 'IGNORED', 'admin-1', client as never),
    /Invalid accounting reconciliation finding status/,
  )
})

test('reconciliation finding status update rolls back when the update fails after prior read', async () => {
  const { client, findings } = persistenceClient()
  await persistAccountingReconciliationReport({
    checkedAt: '2026-05-17T12:00:00.000Z',
    fromDate: '2026-02-16T12:00:00.000Z',
    toDate: '2026-05-17T12:00:00.000Z',
    summary: { total: 1, warning: 0, critical: 1 },
    findings: [{
      severity: 'critical',
      code: 'posted_event_without_external_id',
      accountingEventId: 'event-1',
      message: 'Posted event missing external ID',
      details: { type: 'DAILY_BATCH_GROUP_B' },
    }],
  }, client as never)
  client.failNextUpdate()

  await assert.rejects(
    () => updateAccountingReconciliationFindingStatus('finding-1', 'RESOLVED', 'admin-1', client as never),
    /update failed/,
  )

  assert.equal(findings[0].status, 'OPEN')
  assert.equal(findings[0].statusUpdatedBy, undefined)
})

test('reconciliation status guard migration uses online check constraints', () => {
  const sql = readFileSync(
    'prisma/migrations/20260517153500_accounting_reconciliation_status_guards/migration.sql',
    'utf8',
  )

  assert.match(sql, /"accounting_reconciliation_runs_status_check"[\s\S]+CHECK \("status" IN \('COMPLETED', 'FAILED', 'PARTIAL'\)\) NOT VALID/)
  assert.match(sql, /"accounting_reconciliation_findings_status_check"[\s\S]+CHECK \("status" IN \('OPEN', 'RESOLVED', 'ACCEPTED'\)\) NOT VALID/)
  assert.match(sql, /VALIDATE CONSTRAINT "accounting_reconciliation_runs_status_check"/)
  assert.match(sql, /VALIDATE CONSTRAINT "accounting_reconciliation_findings_status_check"/)
})

test('sources with accounting state report missing mirrored events', () => {
  const rows = cleanRows()
  rows.accountingEvents = []

  const codes = evaluateAccountingReconciliationRows(rows).map((finding) => finding.code)

  assert.ok(codes.includes('source_order_revenue_deferral_without_event'))
  assert.ok(codes.includes('source_order_inventory_allocation_without_event'))
  assert.ok(codes.includes('source_shipment_without_event'))
  assert.ok(codes.includes('source_refund_without_event'))
})

// o3d-bnp6: `old_sync_log_without_mirrored_event` is asked of the database now (see
// collectUnmirroredSyncLogs, proved in tests/db/reconciliation-unmirrored-sync-logs.test.ts). What the
// evaluator does is REPORT what the statement found, bounded, with the exact count of the rest — and
// NEVER work the answer out from the two capped pages, which is the defect this replaced.
function unmirroredRow(syncLogId: string) {
  return {
    syncLogId,
    connector: 'xero',
    type: 'COGS_REVERSAL',
    status: 'PENDING',
    referenceType: 'SalesOrderRefund',
    referenceId: 'refund-1',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
  }
}

test('o3d-bnp6: a sync log the statement found without a mirrored event is reported, fields intact', () => {
  const rows = cleanRows()
  rows.unmirroredSyncLogs = { rows: [unmirroredRow('sync-refund-cogs')], total: 1 }

  const found = evaluateAccountingReconciliationRows(rows).filter((entry) => (
    entry.code === 'old_sync_log_without_mirrored_event'
  ))

  assert.equal(found.length, 1)
  assert.equal(found[0].syncLogId, 'sync-refund-cogs')
  assert.equal(found[0].severity, 'warning')
  assert.deepEqual(found[0].details, {
    connector: 'xero',
    type: 'COGS_REVERSAL',
    status: 'PENDING',
    referenceType: 'SalesOrderRefund',
    referenceId: 'refund-1',
  }, 'the finding carries the same details the page-derived check did, so nothing downstream changes')
  assert.ok(!evaluateAccountingReconciliationRows(rows).some((f) => f.code === UNMIRRORED_SYNC_LOGS_TRUNCATED),
    'and a page that is the whole set says nothing about truncation')
})

test('o3d-bnp6: with the dataset ABSENT, nothing is worked out from the two pages instead', () => {
  // The state the OLD check reported from: a mirrorable sync row on the page, its event gone from the
  // event page. A fallback to the pages here would bring the defect back for any caller that forgot
  // the dataset, so absent must mean "not read" and report nothing for this check.
  const rows = cleanRows()
  rows.accountingEvents = rows.accountingEvents.filter((event) => event.type !== 'COGS_REVERSAL')
  assert.ok(rows.syncLogs.some((log) => log.id === 'sync-refund-cogs' && log.type === 'COGS_REVERSAL'),
    'PRECONDITION: the page holds a mirrorable row whose event is not on the event page')
  assert.equal(rows.unmirroredSyncLogs, undefined, 'PRECONDITION: the dataset was not supplied')

  assert.deepEqual(
    evaluateAccountingReconciliationRows(rows).filter((f) => f.code === 'old_sync_log_without_mirrored_event'),
    [], 'no finding is derived from the pages')
})

test('o3d-bnp6: over the bound, the truncation finding carries the exact count and reaches the run', () => {
  const rows = cleanRows()
  const listed = Array.from({ length: 3 }, (_, i) => unmirroredRow(`sync-${i}`))
  rows.unmirroredSyncLogs = { rows: listed, total: 1_234 }

  const findings = evaluateAccountingReconciliationRows(rows)
  const truncation = findings.filter((f) => f.code === UNMIRRORED_SYNC_LOGS_TRUNCATED)

  assert.equal(findings.filter((f) => f.code === 'old_sync_log_without_mirrored_event').length, 3)
  assert.equal(truncation.length, 1)
  assert.deepEqual(truncation[0].details, { reported: 3, total: 1_234, limit: MAX_UNMIRRORED_SYNC_LOGS })
  assert.match(truncation[0].message, /^1234 accounting sync logs have no mirrored accounting event; only the oldest 3 /)
  assert.ok(RECONCILIATION_TRUNCATION_FINDING_CODES.has(UNMIRRORED_SYNC_LOGS_TRUNCATED),
    'the code is a registered run-level sentinel')
  assert.deepEqual(reconciliationTruncations(findings).map((t) => t.code), [UNMIRRORED_SYNC_LOGS_TRUNCATED],
    'so the run records it and a short list cannot read as complete')
})

test('o3d-bnp6: the bound is DERIVED from what the run view shows', () => {
  assert.equal(MAX_UNMIRRORED_SYNC_LOGS, MAX_RECONCILIATION_FINDINGS_PER_RUN,
    'the bound is the number of findings the run view will display at all')
})

test('shipment COGS revaluation sync logs count as source state for mirrored events', () => {
  const rows = cleanRows()
  rows.syncLogs.push({
    id: 'sync-shipment-cogs-revaluation',
    connector: 'xero',
    type: 'COGS_REVERSAL',
    status: 'SYNCED',
    referenceType: 'Shipment',
    referenceId: 'shipment-1',
    externalTransactionId: 'journal-shipment-cogs-revaluation',
    // o3d-anu8: NULL is the connector's own writeback. Stated rather than defaulted so a fixture
    // that means to model an OPERATOR-ASSERTED row has to say so.
    settlementBasis: null,
    payload: { _idempotencyKey: 'shipment-cogs-revalue:shipment-1:layer-1:20:27.5' },
  })
  rows.accountingEvents.push({
    id: 'event-shipment-cogs-revaluation',
    type: 'COGS_REVERSAL',
    sourceEntityType: 'Shipment',
    sourceEntityId: 'shipment-1',
    businessDate: B_DATE,
    status: 'POSTED',
    idempotencyKey: 'event-shipment-cogs-revaluation-key',
    externalSystem: 'xero',
    externalId: 'journal-shipment-cogs-revaluation',
  })

  const findings = evaluateAccountingReconciliationRows(rows)

  assert.equal(findings.some((finding) => (
    finding.code === 'event_without_source' &&
    finding.accountingEventId === 'event-shipment-cogs-revaluation'
  )), false)
})

test('events report missing source state, posted external IDs, and duplicate external references', () => {
  const rows = cleanRows()
  rows.accountingEvents.push(
    {
      id: 'event-orphan',
      type: 'DAILY_BATCH_GROUP_B',
      sourceEntityType: 'DailyBatch',
      sourceEntityId: 'B-2026-04-20',
      businessDate: new Date('2026-04-20T00:00:00.000Z'),
      status: 'PENDING',
      idempotencyKey: 'event-orphan-key',
      externalSystem: 'xero',
      externalId: null,
    },
    {
      id: 'event-posted-missing-id',
      type: 'DAILY_BATCH_GROUP_B',
      sourceEntityType: 'DailyBatch',
      sourceEntityId: 'B-2026-04-25',
      businessDate: B_DATE,
      status: 'POSTED',
      idempotencyKey: 'event-posted-missing-id-key',
      externalSystem: 'xero',
      externalId: null,
    },
    {
      id: 'event-duplicate-reference',
      type: 'DAILY_BATCH_GROUP_B',
      sourceEntityType: 'DailyBatch',
      sourceEntityId: 'B-2026-04-25',
      businessDate: B_DATE,
      status: 'POSTED',
      idempotencyKey: 'event-duplicate-reference-key',
      externalSystem: 'xero',
      externalId: 'journal-b',
    },
  )

  const codes = evaluateAccountingReconciliationRows(rows).map((finding) => finding.code)

  assert.ok(codes.includes('event_without_source'))
  assert.ok(codes.includes('posted_event_without_external_id'))
  assert.ok(codes.includes('duplicate_external_reference'))
})

test('refund retry sync payload counts as expected refund event source', () => {
  const rows = cleanRows()
  rows.syncLogs = rows.syncLogs.filter((log) => log.type !== 'COGS_REVERSAL')
  rows.refunds[0] = {
    ...rows.refunds[0],
    accountingRetrySyncs: [
      { type: 'UNEARNED_REV_REVERSAL', referenceType: 'SalesOrderRefund', referenceId: 'refund-1' },
    ],
  }
  rows.accountingEvents = rows.accountingEvents.filter((event) => event.type !== 'UNEARNED_REV_REVERSAL')

  const finding = evaluateAccountingReconciliationRows(rows).find((entry) => (
    entry.code === 'source_refund_without_event' &&
    entry.refundId === 'refund-1'
  ))

  assert.ok(finding)
})

test('cancelled terminal order with posted accounting reports missing reversal evidence', () => {
  const rows = cleanRows()
  rows.salesOrders = [{
    ...rows.salesOrders[0],
    id: 'order-cancelled',
    orderNumber: 'SO-CANCELLED',
    status: 'CANCELLED',
  }]
  rows.shipments = []
  rows.refunds = []

  const finding = evaluateAccountingReconciliationRows(rows).find((entry) => (
    entry.code === 'terminal_cancelled_order_missing_reversal_evidence' &&
    entry.orderId === 'order-cancelled'
  ))

  assert.ok(finding)
  assert.equal(finding.severity, 'critical')
})

test('refunded terminal order with posted shipment reports missing credit-note and reversal evidence', () => {
  const rows = cleanRows()
  rows.salesOrders = [{
    ...rows.salesOrders[0],
    status: 'REFUNDED',
    refundStatus: 'FULL',
  }]
  rows.refunds = [{
    ...rows.refunds[0],
    accountingCreditNoteId: null,
    accountingRetrySyncs: null,
  }]
  rows.syncLogs = rows.syncLogs.filter((log) => log.referenceType !== 'SalesOrderRefund')
  rows.accountingEvents = rows.accountingEvents.filter((event) => event.sourceEntityType !== 'SalesOrderRefund')

  const codes = evaluateAccountingReconciliationRows(rows).map((finding) => finding.code)

  assert.ok(codes.includes('terminal_refunded_order_missing_credit_note_evidence'))
  assert.ok(codes.includes('terminal_refunded_order_missing_reversal_evidence'))
})

test('zero-value refund on a posted-shipment order does not require reversal evidence', () => {
  const rows = cleanRows()
  rows.salesOrders = [{
    ...rows.salesOrders[0],
    status: 'REFUNDED',
    refundStatus: 'FULL',
  }]
  rows.refunds = [{
    ...rows.refunds[0],
    accountingRetrySyncs: null,
    totalBase: '0',
  }]
  rows.syncLogs = rows.syncLogs.filter((log) => log.type !== 'COGS_REVERSAL')
  rows.accountingEvents = rows.accountingEvents.filter((event) => event.type !== 'COGS_REVERSAL')

  const codes = evaluateAccountingReconciliationRows(rows).map((finding) => finding.code)

  assert.equal(codes.includes('terminal_refunded_order_missing_reversal_evidence'), false)
})

test('live sync status membership gates terminal credit-note evidence', () => {
  for (const status of ['PENDING', 'PROCESSING', 'SYNCED']) {
    const rows = cleanRows()
    rows.salesOrders = [{ ...rows.salesOrders[0], status: 'REFUNDED', refundStatus: 'FULL' }]
    rows.refunds = [{ ...rows.refunds[0], accountingCreditNoteId: null }]
    rows.syncLogs = rows.syncLogs.filter((log) => log.referenceType !== 'SalesOrderRefund')
    rows.accountingEvents = rows.accountingEvents.filter((event) => event.sourceEntityType !== 'SalesOrderRefund' || event.type !== 'CREDIT_NOTE')
    rows.syncLogs.push({
      id: `sync-refund-credit-note-${status}`,
      connector: 'xero',
      type: 'CREDIT_NOTE',
      status,
      referenceType: 'SalesOrderRefund',
      referenceId: 'refund-1',
      externalTransactionId: status === 'SYNCED' ? 'credit-note-1' : null,
      // o3d-anu8: NULL is the connector's own writeback. Stated rather than defaulted so a fixture
      // that means to model an OPERATOR-ASSERTED row has to say so.
      settlementBasis: null,
      payload: { _idempotencyKey: `sales-order-refund:refund-1:credit-note:${status}` },
    })

    const codes = evaluateAccountingReconciliationRows(rows).map((finding) => finding.code)

    assert.equal(codes.includes('terminal_refunded_order_missing_credit_note_evidence'), false)
  }

  for (const status of ['FAILED', 'REJECTED']) {
    const rows = cleanRows()
    rows.salesOrders = [{ ...rows.salesOrders[0], status: 'REFUNDED', refundStatus: 'FULL' }]
    rows.refunds = [{ ...rows.refunds[0], accountingCreditNoteId: null }]
    rows.syncLogs = rows.syncLogs.filter((log) => log.referenceType !== 'SalesOrderRefund')
    rows.accountingEvents = rows.accountingEvents.filter((event) => event.sourceEntityType !== 'SalesOrderRefund' || event.type !== 'CREDIT_NOTE')
    rows.syncLogs.push({
      id: `sync-refund-credit-note-${status}`,
      connector: 'xero',
      type: 'CREDIT_NOTE',
      status,
      referenceType: 'SalesOrderRefund',
      referenceId: 'refund-1',
      externalTransactionId: null,
      // o3d-anu8: NULL is the connector's own writeback. Stated rather than defaulted so a fixture
      // that means to model an OPERATOR-ASSERTED row has to say so.
      settlementBasis: null,
      payload: { _idempotencyKey: `sales-order-refund:refund-1:credit-note:${status}` },
    })

    const codes = evaluateAccountingReconciliationRows(rows).map((finding) => finding.code)

    assert.equal(codes.includes('terminal_refunded_order_missing_credit_note_evidence'), true)
  }
})

test('cancelled terminal order with reversal evidence stays clean', () => {
  const rows = cleanRows()
  rows.salesOrders = [{
    ...rows.salesOrders[0],
    id: 'order-cancelled',
    orderNumber: 'SO-CANCELLED',
    status: 'CANCELLED',
  }]
  rows.shipments = []
  rows.refunds = [{
    ...rows.refunds[0],
    orderId: 'order-cancelled',
  }]
  rows.syncLogs = rows.syncLogs.filter((log) => log.referenceType !== 'SalesOrderRefund')
  rows.syncLogs.push({
    id: 'sync-cancelled-reversal',
    connector: 'xero',
    type: 'COGS_REVERSAL',
    status: 'SYNCED',
    referenceType: 'SalesOrderRefund',
    referenceId: 'refund-1',
    externalTransactionId: 'cancelled-reversal-1',
    // o3d-anu8: NULL is the connector's own writeback. Stated rather than defaulted so a fixture
    // that means to model an OPERATOR-ASSERTED row has to say so.
    settlementBasis: null,
    payload: { _idempotencyKey: 'sales-order-refund:refund-1:cogs-reversal' },
  })

  const codes = evaluateAccountingReconciliationRows(rows).map((finding) => finding.code)

  assert.equal(codes.includes('terminal_cancelled_order_missing_reversal_evidence'), false)
})

test('refund sync evidence on a cancelled order still reports missing mirrored event', () => {
  const rows = cleanRows()
  rows.salesOrders = [{
    ...rows.salesOrders[0],
    id: 'order-cancelled',
    orderNumber: 'SO-CANCELLED',
    status: 'CANCELLED',
  }]
  rows.refunds = [{
    ...rows.refunds[0],
    orderId: 'order-cancelled',
    accountingRetrySyncs: [
      { type: 'COGS_REVERSAL', referenceType: 'SalesOrderRefund', referenceId: 'refund-1' },
    ],
  }]
  rows.accountingEvents = rows.accountingEvents.filter((event) => event.sourceEntityType !== 'SalesOrderRefund')

  const codes = evaluateAccountingReconciliationRows(rows).map((finding) => finding.code)

  assert.equal(codes.includes('source_refund_without_event'), true)
})

test('refunded terminal order with credit-note and reversal evidence stays clean', () => {
  const rows = cleanRows()
  rows.salesOrders = [{
    ...rows.salesOrders[0],
    status: 'PARTIALLY_REFUNDED',
  }]
  rows.syncLogs.push({
    id: 'sync-refund-credit-note',
    connector: 'xero',
    type: 'CREDIT_NOTE',
    status: 'SYNCED',
    referenceType: 'SalesOrderRefund',
    referenceId: 'refund-1',
    externalTransactionId: 'credit-note-1',
    // o3d-anu8: NULL is the connector's own writeback. Stated rather than defaulted so a fixture
    // that means to model an OPERATOR-ASSERTED row has to say so.
    settlementBasis: null,
    payload: { _idempotencyKey: 'sales-order-refund:refund-1:credit-note' },
  })

  const codes = evaluateAccountingReconciliationRows(rows).map((finding) => finding.code)

  assert.equal(codes.includes('terminal_refunded_order_missing_credit_note_evidence'), false)
  assert.equal(codes.includes('terminal_refunded_order_missing_reversal_evidence'), false)
})

test('row cap exhaustion emits an incomplete-report warning', () => {
  const rows = cleanRows()
  rows.salesOrders = Array.from({ length: 10_000 }, (_, index) => ({
    ...rows.salesOrders[0],
    id: `order-${index}`,
    orderNumber: `SO-${index}`,
    revenueDeferredDate: null,
    inventoryAllocatedDate: null,
  }))
  rows.shipments = []
  rows.refunds = []
  rows.syncLogs = []
  rows.accountingEvents = []

  const finding = evaluateAccountingReconciliationRows(rows).find((entry) => (
    entry.code === 'reconciliation_row_cap_reached'
  ))

  assert.ok(finding)
  assert.equal((finding.details as { dataset?: unknown }).dataset, 'salesOrders')
})

test('accounting reconciliation row collection selects required datasets', async () => {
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
    salesOrderRefund: {
      async findMany(args: unknown) {
        calls.salesOrderRefund = args
        return []
      },
    },
    accountingSyncLog: {
      async findMany(args: unknown) {
        calls.accountingSyncLog = args
        return []
      },
    },
    accountingEvent: {
      async findMany(args: unknown) {
        calls.accountingEvent = args
        return []
      },
    },
    accountingEventLog: {
      async findMany(args: unknown) {
        calls.accountingEventLog = args
        return []
      },
    },
    // o3d-11rf r4: required by the client type, so every double has to answer it. See the
    // contradiction-query tests below for what this statement is asserted to be.
    async $queryRaw() { return [] },
  }

  await collectAccountingReconciliationRows(client)

  assert.ok(calls.salesOrder)
  assert.ok(calls.shipment)
  assert.ok(calls.salesOrderRefund)
  assert.ok(calls.accountingSyncLog)
  assert.ok(calls.accountingEvent)
  assert.ok(calls.accountingEventLog)
  const salesOrderCall = calls.salesOrder as {
    where: {
      OR: Array<{
        revenueDeferredDate?: { gte?: unknown }
        inventoryAllocatedDate?: { gte?: unknown }
        status?: { in?: string[] }
        refundStatus?: { not?: string }
        updatedAt?: { gte?: unknown }
      }>
    }
    take: number
  }
  const salesOrderWhere = salesOrderCall.where
  assert.ok(salesOrderWhere.OR[0].revenueDeferredDate?.gte instanceof Date)
  assert.ok(salesOrderWhere.OR[1].inventoryAllocatedDate?.gte instanceof Date)
  assert.deepEqual(salesOrderWhere.OR[2].status, {
    in: ['CANCELLED', 'COMPLETED', 'DELIVERED'],
  })
  assert.ok(salesOrderWhere.OR[2].updatedAt?.gte instanceof Date)
  // Refunded orders may sit in a non-terminal lifecycle status now — scanned via refundStatus.
  assert.deepEqual(salesOrderWhere.OR[3].refundStatus, { not: 'NONE' })
  assert.ok(salesOrderWhere.OR[3].updatedAt?.gte instanceof Date)
  assert.equal(salesOrderCall.take, 10000)
  const shipmentWhere = (calls.shipment as { where: { shipmentJournalDate: { gte?: unknown } } }).where
  assert.ok(shipmentWhere.shipmentJournalDate.gte instanceof Date)
  assert.equal((calls.shipment as { take: number }).take, 10000)
  assert.equal((calls.salesOrderRefund as { take: number }).take, 10000)
  assert.equal((calls.accountingSyncLog as { take: number }).take, 10000)
  assert.equal((calls.accountingEvent as { take: number }).take, 10000)
})

// --- o3d-0qoo: persisted daily-batch referenceIds ---

const A1_REF = 'A1-2026-04-24-abcd1234'
const A2_REF = 'A2-2026-04-24-0badf00d'
const B_REF = 'B-2026-04-25-beefcafe'

const DAILY_BATCH_SOURCE_CODES = [
  'source_order_revenue_deferral_without_event',
  'source_order_inventory_allocation_without_event',
  'source_shipment_without_event',
]

/**
 * cleanRows() in the live Xero shape: every daily-batch referenceId (and therefore
 * every mirrored sourceEntityId, which accounting-event-mirror copies verbatim)
 * carries the `-<8 hex>` digest suffix. `midnightCrossing` additionally moves the
 * stage stamps past UTC midnight into the day after the batch date.
 */
function persistedRefRows(options: { midnightCrossing?: boolean } = {}): AccountingReconciliationRows {
  const rows = cleanRows()
  const a1Stamp = options.midnightCrossing ? new Date('2026-04-25T00:00:03.000Z') : A1_DATE
  const a2Stamp = options.midnightCrossing ? new Date('2026-04-25T00:00:07.000Z') : A2_DATE
  const bStamp = options.midnightCrossing ? new Date('2026-04-26T00:00:04.000Z') : B_DATE
  rows.salesOrders[0] = {
    ...rows.salesOrders[0],
    revenueDeferredDate: a1Stamp,
    revenueDeferredBatchRef: A1_REF,
    inventoryAllocatedDate: a2Stamp,
    inventoryAllocatedBatchRef: A2_REF,
  }
  rows.shipments[0] = {
    ...rows.shipments[0],
    shipmentJournalDate: bStamp,
    shipmentJournalBatchRef: B_REF,
  }
  rows.syncLogs = rows.syncLogs.map((log) => (
    log.type === 'DAILY_BATCH_REVENUE_DEFERRAL'
      ? { ...log, referenceId: A1_REF }
      : log.type === 'DAILY_BATCH_INVENTORY_ALLOC'
        ? { ...log, referenceId: A2_REF }
        : log.type === 'DAILY_BATCH_GROUP_B'
          ? { ...log, referenceId: B_REF }
          : log
  ))
  rows.accountingEvents = rows.accountingEvents.map((event) => (
    event.type === 'DAILY_BATCH_REVENUE_DEFERRAL'
      ? { ...event, sourceEntityId: A1_REF }
      : event.type === 'DAILY_BATCH_INVENTORY_ALLOC'
        ? { ...event, sourceEntityId: A2_REF }
        : event.type === 'DAILY_BATCH_GROUP_B'
          ? { ...event, sourceEntityId: B_REF }
          : event
  ))
  return rows
}

test('o3d-0qoo: persisted batch refs match the event a midnight-crossing batch mirrored', () => {
  const codes = evaluateAccountingReconciliationRows(persistedRefRows({ midnightCrossing: true }))
    .map((finding) => finding.code)
  for (const code of [...DAILY_BATCH_SOURCE_CODES, 'event_without_source']) {
    assert.ok(!codes.includes(code), `${code} must not fire when the persisted ref names the mirrored event`)
  }
})

test('o3d-0qoo: legacy rows without a persisted ref still derive the source key from the stamp', () => {
  const rows = cleanRows()
  // Pre-migration shape: stamps only. Bare (digest-less) references on both
  // sides, so the derived key still ties the source to its event exactly as before.
  rows.salesOrders[0] = {
    ...rows.salesOrders[0],
    revenueDeferredBatchRef: null,
    inventoryAllocatedBatchRef: null,
  }
  rows.shipments[0] = { ...rows.shipments[0], shipmentJournalBatchRef: null }

  assert.deepEqual(evaluateAccountingReconciliationRows(rows), [])
})

test('o3d-0qoo: a Xero digest ref no longer double-mismatches in both directions', () => {
  // Before the persisted ref existed this module derived a bare `A1-<date>` and
  // compared it to the mirrored `A1-<date>-<digest>` with no digest stripping, so a
  // single healthy Xero batch reported BOTH a source_*_without_event and an
  // event_without_source — with the stamps and the batch date in perfect agreement.
  const findings = evaluateAccountingReconciliationRows(persistedRefRows())
  const codes = findings.map((finding) => finding.code)
  for (const code of DAILY_BATCH_SOURCE_CODES) {
    assert.ok(!codes.includes(code), `${code} must not fire for a digest-shaped persisted ref`)
  }
  assert.ok(!codes.includes('event_without_source'),
    'the same journal must not be reported as an orphan event in the reverse direction')
  assert.deepEqual(findings, [])
})

test('o3d-0qoo: a persisted batch ref with no mirrored event still reports the missing event', () => {
  const rows = persistedRefRows()
  rows.accountingEvents = rows.accountingEvents.filter((event) => event.type !== 'DAILY_BATCH_REVENUE_DEFERRAL')

  const finding = evaluateAccountingReconciliationRows(rows)
    .find((entry) => entry.code === 'source_order_revenue_deferral_without_event')

  assert.ok(finding, 'expected the missing-event finding to still be reported')
  assert.equal(finding!.orderId, 'order-1')
  // Reported against the reference the batch actually wrote, not a derived guess.
  assert.equal((finding!.details as { sourceEntityId: string }).sourceEntityId, A1_REF)
})

// o3d-cvj9: a *_INVOICE_UPDATE posts a REVISION of a document that already exists and the
// connector hands back the id it gave the create, so a create plus its revisions legitimately
// share one external reference. Before the mirrored revision could reach POSTED at all, the
// update sync log never got an externalTransactionId, so this was never observable; it is now.
function invoiceSyncLog(id: string, type: string, referenceId: string, externalTransactionId: string) {
  return {
    id,
    connector: 'xero',
    type,
    status: 'SYNCED',
    referenceType: 'SalesOrder',
    referenceId,
    externalTransactionId,
    // o3d-anu8: NULL is the connector's own writeback. Stated rather than defaulted so a fixture
    // that means to model an OPERATOR-ASSERTED row has to say so.
    settlementBasis: null,
    payload: { date: '2026-04-25' },
  }
}

function duplicateReferenceFindings(rows: AccountingReconciliationRows, reference: string) {
  return evaluateAccountingReconciliationRows(rows).filter((finding) => (
    finding.code === 'duplicate_external_reference' &&
    (finding.details as { externalReference?: string }).externalReference === reference
  ))
}

test('a sales invoice and its update sharing one external id are not a duplicate reference', () => {
  const rows = cleanRows()
  rows.syncLogs.push(
    invoiceSyncLog('sync-invoice', 'SALES_INVOICE', 'order-1', 'INV-9'),
    invoiceSyncLog('sync-invoice-update', 'SALES_INVOICE_UPDATE', 'order-1', 'INV-9'),
  )

  assert.deepEqual(duplicateReferenceFindings(rows, 'xero|INV-9'), [])
})

test('one external id claimed by two sales orders is still a duplicate reference', () => {
  const rows = cleanRows()
  rows.syncLogs.push(
    invoiceSyncLog('sync-invoice-update-1', 'SALES_INVOICE_UPDATE', 'order-1', 'INV-9'),
    invoiceSyncLog('sync-invoice-update-2', 'SALES_INVOICE_UPDATE', 'order-2', 'INV-9'),
  )

  const findings = duplicateReferenceFindings(rows, 'xero|INV-9')
  assert.equal(findings.length, 1, 'a reference spanning two source documents must stay critical')
  assert.equal(findings[0].severity, 'critical')
  assert.deepEqual(
    (findings[0].details as { syncLogIds: string[] }).syncLogIds,
    ['sync-invoice-update-1', 'sync-invoice-update-2'],
  )
})

test('one document posted by two create sync logs is still a duplicate reference', () => {
  const rows = cleanRows()
  rows.syncLogs.push(
    invoiceSyncLog('sync-invoice-1', 'SALES_INVOICE', 'order-1', 'INV-9'),
    invoiceSyncLog('sync-invoice-2', 'SALES_INVOICE', 'order-1', 'INV-9'),
    invoiceSyncLog('sync-invoice-update', 'SALES_INVOICE_UPDATE', 'order-1', 'INV-9'),
  )

  const findings = duplicateReferenceFindings(rows, 'xero|INV-9')
  assert.equal(findings.length, 1, 'two creates for one document is the double post the check exists for')
  assert.deepEqual(
    (findings[0].details as { syncLogIds: string[] }).syncLogIds,
    ['sync-invoice-1', 'sync-invoice-2', 'sync-invoice-update'],
  )
})

// o3d-cvj9 r2: the exemption above rests on `referenceType`/`referenceId`, which name the SOURCE
// ROW a sync log was raised from — not the ledger document it posted. Those are not the same thing,
// so a source key alone waved through pairings the mirror itself refuses: a sales invoice and a
// purchase bill are different documents in Xero however their source rows happen to be keyed, and
// `resolveDocumentRevisionExternalIdClaim` will not let one take the other's id. Reconciliation now
// exempts exactly what the mirror permits — one document-revision FAMILY — and no more.

function familySyncLog(id: string, type: string, referenceType: string, referenceId: string, externalTransactionId: string) {
  return {
    id,
    connector: 'xero',
    type,
    status: 'SYNCED',
    referenceType,
    referenceId,
    externalTransactionId,
    // o3d-anu8: NULL is the connector's own writeback. Stated rather than defaulted so a fixture
    // that means to model an OPERATOR-ASSERTED row has to say so.
    settlementBasis: null,
    payload: { date: '2026-04-25' },
  }
}

test('o3d-cvj9 r2: a purchase-bill revision may not share a sales invoice reference, however the source rows are keyed', () => {
  const rows = cleanRows()
  rows.syncLogs.push(
    familySyncLog('sync-sales-invoice', 'SALES_INVOICE', 'SalesOrder', 'order-1', 'INV-9'),
    familySyncLog('sync-bill-update', 'PURCHASE_INVOICE_UPDATE', 'SalesOrder', 'order-1', 'INV-9'),
  )

  const findings = duplicateReferenceFindings(rows, 'xero|INV-9')
  assert.equal(findings.length, 1, 'a bill revision is not a revision of a sales invoice')
  assert.equal(findings[0].severity, 'critical')
  assert.deepEqual(
    (findings[0].details as { syncLogIds: string[] }).syncLogIds,
    ['sync-sales-invoice', 'sync-bill-update'],
  )
})

test('o3d-cvj9 r2: two revisions of DIFFERENT families sharing one reference are a duplicate, create or no create', () => {
  // No create row at all, so the `creates <= 1` half cannot see this one either.
  const rows = cleanRows()
  rows.syncLogs.push(
    familySyncLog('sync-invoice-update', 'SALES_INVOICE_UPDATE', 'SalesOrder', 'order-1', 'INV-9'),
    familySyncLog('sync-bill-update', 'PURCHASE_INVOICE_UPDATE', 'SalesOrder', 'order-1', 'INV-9'),
  )

  const findings = duplicateReferenceFindings(rows, 'xero|INV-9')
  assert.equal(findings.length, 1)
  assert.equal(findings[0].severity, 'critical')
})

test('o3d-cvj9 r2: a type in NO revision family is its own family, never somebody else\'s revision', () => {
  // CREDIT_NOTE neither creates nor revises a revisable document, so it counts as one create and
  // would otherwise be exempted as the "create" a sales-invoice revision is allowed to follow.
  const rows = cleanRows()
  rows.syncLogs.push(
    familySyncLog('sync-credit-note', 'CREDIT_NOTE', 'SalesOrder', 'order-1', 'INV-9'),
    familySyncLog('sync-invoice-update', 'SALES_INVOICE_UPDATE', 'SalesOrder', 'order-1', 'INV-9'),
  )

  const findings = duplicateReferenceFindings(rows, 'xero|INV-9')
  assert.equal(findings.length, 1)
  assert.equal(findings[0].severity, 'critical')
})

test('o3d-cvj9 r2: a purchase bill and ITS OWN update on one PO still share a reference legitimately', () => {
  // The non-regression half: PURCHASE_INVOICE and PURCHASE_INVOICE_UPDATE are one family, and both
  // are raised against the PurchaseOrder row, so this is the ordinary edited-bill shape.
  const rows = cleanRows()
  rows.syncLogs.push(
    familySyncLog('sync-bill', 'PURCHASE_INVOICE', 'PurchaseOrder', 'po-1', 'BILL-3'),
    familySyncLog('sync-bill-update-1', 'PURCHASE_INVOICE_UPDATE', 'PurchaseOrder', 'po-1', 'BILL-3'),
    familySyncLog('sync-bill-update-2', 'PURCHASE_INVOICE_UPDATE', 'PurchaseOrder', 'po-1', 'BILL-3'),
  )

  assert.deepEqual(duplicateReferenceFindings(rows, 'xero|BILL-3'), [])
})

// ---------------------------------------------------------------------------------------------
// o3d-cvj9 r7 (Codex r7, HIGH) — THE OPERATOR SURFACE FOR AN IDENTIFIER THAT MOVED ON A GUESS.
//
// The mirror answers a pair it cannot order, in the direction that converges, and says so. Round 6
// then named the gap: the saying-so lived in an audit row's metadata and NOTHING LISTED IT. These
// cover the listing — the read that finds the entries, and the finding that makes one checkable.
// ---------------------------------------------------------------------------------------------

test('o3d-cvj9 r7: the report reads the handovers made on an assumed order, bounded by its lookback', async () => {
  const calls: Record<string, unknown> = {}
  const client = {
    salesOrder: { async findMany() { return [] } },
    shipment: { async findMany() { return [] } },
    salesOrderRefund: { async findMany() { return [] } },
    accountingSyncLog: { async findMany() { return [] } },
    accountingEvent: { async findMany() { return [] } },
    accountingEventLog: {
      async findMany(args: unknown) {
        calls.accountingEventLog = args
        return []
      },
    },
    async $queryRaw() { return [] },
  }

  const toDate = new Date('2026-08-20T00:00:00.000Z')
  const rows = await collectAccountingReconciliationRows(client, { lookbackDays: 30, toDate })

  const call = calls.accountingEventLog as { where: { action?: string; createdAt?: { gte?: Date } }; take?: number }
  assert.ok(call, 'the dataset is read at all — without this the finding can never fire in production')
  assert.equal(
    call.where.action,
    'superseded_by_assumed_order',
    'selected on the ASSUMED action alone, so a handover the stamps settled is never listed for review',
  )
  assert.deepEqual(
    call.where.createdAt,
    { gte: reconciliationLookbackDate(30, toDate) },
    'bounded by the report window like every other dataset; an unbounded read re-reports for ever and stops being read',
  )
  assert.equal(rows.revisionClaimLogs?.length, 0, 'and the dataset reaches the evaluator, empty or not')
})

test('o3d-cvj9 r7: a claim that moved on an assumed order is reported for review, with both rows named', () => {
  const rows = cleanRows()
  rows.revisionClaimLogs = [{
    id: 'log-1',
    accountingEventId: 'event-holder',
    action: 'superseded_by_assumed_order',
    metadata: {
      connector: 'xero',
      externalId: 'INV-9',
      orderingBasis: 'create_precedes_untimed_write',
      supersededByEventId: 'event-revision',
      syncType: 'SALES_INVOICE_UPDATE',
      referenceType: 'SalesOrder',
      referenceId: 'order-1',
    },
    createdAt: new Date('2026-08-19T10:06:00.000Z'),
  }]

  const findings = evaluateAccountingReconciliationRows(rows)
    .filter((finding) => finding.code === 'document_claim_moved_on_assumed_order')

  assert.equal(findings.length, 1)
  assert.equal(findings[0].severity, 'warning', 'unverified is not the same as broken — the critical next door is')
  assert.equal(findings[0].accountingEventId, 'event-revision', 'keyed to the row that now holds the document id')
  assert.deepEqual(findings[0].details, {
    connector: 'xero',
    externalId: 'INV-9',
    orderingBasis: 'create_precedes_untimed_write',
    releasedByEventId: 'event-holder',
    holdingEventId: 'event-revision',
    syncType: 'SALES_INVOICE_UPDATE',
    referenceType: 'SalesOrder',
    referenceId: 'order-1',
    movedAt: '2026-08-19T10:06:00.000Z',
  })
})

test('o3d-cvj9 r7: an entry whose metadata lost the taker is still traced to a document, not dropped', () => {
  // A finding an operator cannot act on is the failure this whole surface exists to avoid, so a
  // malformed entry degrades to "here is the row that released the id" rather than to silence.
  const rows = cleanRows()
  rows.revisionClaimLogs = [{
    id: 'log-1',
    accountingEventId: 'event-holder',
    action: 'superseded_by_assumed_order',
    metadata: { connector: 'xero', externalId: 'INV-9' },
    createdAt: new Date('2026-08-19T10:06:00.000Z'),
  }]

  const findings = evaluateAccountingReconciliationRows(rows)
    .filter((finding) => finding.code === 'document_claim_moved_on_assumed_order')

  assert.equal(findings.length, 1)
  assert.equal(findings[0].accountingEventId, 'event-holder')
  assert.match(findings[0].message, /INV-9/)
})

test('o3d-cvj9 r7: fixtures that never read the dataset report neither a finding nor a row cap', () => {
  // `revisionClaimLogs` is optional, and absent must stay distinguishable from empty: reading it as
  // zero would make a dataset that was never queried look like one that returned nothing.
  const rows = cleanRows()
  assert.equal(rows.revisionClaimLogs, undefined)
  assert.deepEqual(
    evaluateAccountingReconciliationRows(rows)
      .filter((finding) => finding.code === 'document_claim_moved_on_assumed_order'
        || (finding.details as { dataset?: string })?.dataset === 'revisionClaimLogs'),
    [],
  )
})

// --- o3d-ecow: the legacy rows o3d-0qoo deliberately left alone ---

/**
 * The pre-migration Xero shape: the batch ref column is empty (those rows carry no persisted ref and
 * never will), so the source key can only be DERIVED from the stage stamp and comes out bare — while
 * the sync log and the mirrored event both carry the live `-<8 hex>` digest, because
 * accounting-event-mirror copies the referenceId verbatim. Nothing else is wrong with these rows: the
 * stamps agree with the batch date, and no midnight is crossed.
 */
function legacyDigestRows(): AccountingReconciliationRows {
  const rows = persistedRefRows()
  rows.salesOrders[0] = {
    ...rows.salesOrders[0],
    revenueDeferredBatchRef: null,
    inventoryAllocatedBatchRef: null,
  }
  rows.shipments[0] = { ...rows.shipments[0], shipmentJournalBatchRef: null }
  return rows
}

test('o3d-ecow: a LEGACY Xero row and the event it mirrored are one journal, not two findings', () => {
  // Every healthy legacy Xero daily batch was reported TWICE: `source_*_without_event` going forward,
  // because the derived `A1-<date>` never equalled the mirrored `A1-<date>-<digest>`, and
  // `event_without_source` coming back, for the same reason from the other side. o3d-0qoo fixed the
  // rows staged after its migration and said in as many words that it was leaving these alone.
  const findings = evaluateAccountingReconciliationRows(legacyDigestRows())
  const codes = findings.map((finding) => finding.code)

  for (const code of DAILY_BATCH_SOURCE_CODES) {
    assert.ok(!codes.includes(code), `${code} must not fire for a legacy row whose event carries a digest`)
  }
  assert.ok(!codes.includes('event_without_source'),
    'and the same journal must not come back as an orphan event in the reverse direction')
  assert.deepEqual(findings, [])
})

test('o3d-ecow: the bridge matches the batch the row NAMES, not any batch with a digest on it', () => {
  // The bridge strips a digest; it must not strip the date with it. A legacy row stamped on the 24th
  // whose only mirrored event belongs to the 23rd is a real gap, and both directions must still say so
  // — otherwise the fix has replaced double-reporting with under-reporting, which is worse.
  const rows = legacyDigestRows()
  const wrongDay = 'A1-2026-04-23-abcd1234'
  rows.accountingEvents = rows.accountingEvents.map((event) => (
    event.type === 'DAILY_BATCH_REVENUE_DEFERRAL' ? { ...event, sourceEntityId: wrongDay } : event
  ))
  rows.syncLogs = rows.syncLogs.map((log) => (
    log.type === 'DAILY_BATCH_REVENUE_DEFERRAL' ? { ...log, referenceId: wrongDay } : log
  ))

  const findings = evaluateAccountingReconciliationRows(rows)
  const codes = findings.map((finding) => finding.code)

  assert.ok(codes.includes('source_order_revenue_deferral_without_event'),
    'the row stamped on the 24th still has no mirrored event')
  const orphan = findings.find((finding) => finding.code === 'event_without_source')
  assert.ok(orphan, 'and the event on the 23rd still has no source')
  assert.equal((orphan!.details as { sourceEntityId: string }).sourceEntityId, wrongDay)
  assert.equal(codes.filter((code) => DAILY_BATCH_SOURCE_CODES.includes(code)).length, 1,
    'A2 and Group B are untouched and stay clean')
})

test('o3d-ecow: a PERSISTED ref is matched exactly — the digest is not stripped to meet it', () => {
  // The split o3d-0qoo drew, and the reason the bridge is carried per key rather than switched on for
  // the whole module. A persisted ref IS the referenceId the batch wrote; a digest-suffixed event
  // beside a bare persisted ref is a different journal, and bridging it would vouch for the wrong one.
  const rows = persistedRefRows()
  rows.salesOrders[0] = { ...rows.salesOrders[0], revenueDeferredBatchRef: 'A1-2026-04-24' }

  const codes = evaluateAccountingReconciliationRows(rows).map((finding) => finding.code)

  assert.ok(codes.includes('source_order_revenue_deferral_without_event'),
    'the persisted ref names a journal that was never mirrored')
  assert.ok(codes.includes('event_without_source'),
    'and the digest-suffixed event it sits beside is not that journal')
})

// --- o3d-ecow round 2: a same-day SPLIT is the one thing a bare key cannot resolve ---

const A1_SPLIT_REF = 'A1-2026-04-24-99999999'

/**
 * The legacy shape, on a day whose A1 batch was SPLIT into two journals.
 *
 * Both journals posted and both mirrored, so the sync-log direction (which matches exactly) is
 * clean. What is NOT clean is the bridge: strip the digest off either event and you get the same
 * `A1-2026-04-24` the legacy row derives, so each journal answers for the other.
 */
function splitLegacyDigestRows(): AccountingReconciliationRows {
  const rows = legacyDigestRows()
  const a1Event = rows.accountingEvents.find((event) => event.type === 'DAILY_BATCH_REVENUE_DEFERRAL')!
  const a1Log = rows.syncLogs.find((log) => log.type === 'DAILY_BATCH_REVENUE_DEFERRAL')!
  rows.accountingEvents = [
    ...rows.accountingEvents,
    { ...a1Event, id: 'event-a1-split', sourceEntityId: A1_SPLIT_REF, externalId: 'journal-a1-split' },
  ]
  rows.syncLogs = [
    ...rows.syncLogs,
    { ...a1Log, id: 'sync-a1-split', referenceId: A1_SPLIT_REF, externalTransactionId: 'journal-a1-split' },
  ]
  return rows
}

test('o3d-ecow r2: one same-day split journal no longer vouches for another', () => {
  // THE DEFECT. The bridge takes the digest off, and the digest is the ONLY thing separating two
  // journals of the same group and date. So a legacy row whose own journal was never mirrored was
  // satisfied by the OTHER split's event (forward), and a duplicate or orphaned split journal was
  // satisfied by the other split's source rows (reverse) — each direction silently answered by a
  // journal it was not asking about. Round 1 shipped that as a clean pass.
  const findings = evaluateAccountingReconciliationRows(splitLegacyDigestRows())

  assert.equal(findings.length, 1, `expected exactly one finding, got ${JSON.stringify(findings.map((f) => f.code))}`)
  const [finding] = findings
  assert.equal(finding.code, DAILY_BATCH_SPLIT_BRIDGE_AMBIGUOUS)
  assert.equal(finding.severity, 'warning')
  const details = finding.details as { sourceEntityId: string; candidateSourceEntityIds: string[] }
  assert.equal(details.sourceEntityId, 'A1-2026-04-24', 'reported against the bare key that cannot decide')
  assert.deepEqual([...details.candidateSourceEntityIds].sort(), [A1_REF, A1_SPLIT_REF].sort(),
    'and it names every journal the key matches, so a human can check them in the ledger')
  assert.match(finding.message, /cannot be established/i)
})

test('o3d-ecow r2: the ambiguity is reported ONCE, not once per staged row', () => {
  // A split day can carry thousands of staged orders. A finding each would say the same
  // unresolvable thing thousands of times and push the rest of the report past the per-run cap.
  const rows = splitLegacyDigestRows()
  rows.salesOrders = [
    rows.salesOrders[0],
    { ...rows.salesOrders[0], id: 'order-2', orderNumber: 'SO-2', inventoryAllocatedDate: null },
    { ...rows.salesOrders[0], id: 'order-3', orderNumber: 'SO-3', inventoryAllocatedDate: null },
  ]

  const findings = evaluateAccountingReconciliationRows(rows)
  assert.equal(findings.filter((f) => f.code === DAILY_BATCH_SPLIT_BRIDGE_AMBIGUOUS).length, 1)
  assert.equal(findings.length, 1, 'and nothing else fires: A2 and Group B are unsplit and still match')
})

test('o3d-ecow r2: an UNSPLIT legacy day still bridges silently — round 1 is not undone', () => {
  // The whole point of the bridge is that a healthy legacy Xero batch stopped double-reporting. One
  // journal for the key means the bare match names exactly that journal, and nothing is ambiguous.
  assert.deepEqual(evaluateAccountingReconciliationRows(legacyDigestRows()), [])
})

test('o3d-ecow r2: a split day with PERSISTED refs is matched exactly and never goes near the bridge', () => {
  // Persisted identity is the case o3d-0qoo built for: the row names its own journal, so a split is
  // not ambiguous at all — and the journal nothing points at is a plain orphan, reported as one.
  const rows = persistedRefRows()
  const a1Event = rows.accountingEvents.find((event) => event.type === 'DAILY_BATCH_REVENUE_DEFERRAL')!
  const a1Log = rows.syncLogs.find((log) => log.type === 'DAILY_BATCH_REVENUE_DEFERRAL')!
  rows.accountingEvents = [
    ...rows.accountingEvents,
    { ...a1Event, id: 'event-a1-split', sourceEntityId: A1_SPLIT_REF, externalId: 'journal-a1-split' },
  ]
  rows.syncLogs = [
    ...rows.syncLogs,
    { ...a1Log, id: 'sync-a1-split', referenceId: A1_SPLIT_REF, externalTransactionId: 'journal-a1-split' },
  ]

  const findings = evaluateAccountingReconciliationRows(rows)
  const codes = findings.map((finding) => finding.code)
  assert.ok(!codes.includes(DAILY_BATCH_SPLIT_BRIDGE_AMBIGUOUS), 'nothing was bridged, so nothing is ambiguous')
  const orphan = findings.find((finding) => finding.code === 'event_without_source')
  assert.ok(orphan, 'the second journal has no source state of its own and is reported')
  assert.equal((orphan!.details as { sourceEntityId: string }).sourceEntityId, A1_SPLIT_REF)
})

// ---------------------------------------------------------------------------
// o3d-anu8 — A LIVE SYNC ROW IS EVIDENCE ONLY WHEN THE CONNECTOR PUT IT THERE.
//
// `syncLogHasLiveEvidence` is the reason a missing-evidence finding is NOT raised. That reading
// holds for a row the processor wrote — SYNCED means the ledger answered. It does not hold for a
// row an operator settled, where the id was typed and no call was made, and where silencing the
// finding removes the only thing that would have told anybody to go and look.
// ---------------------------------------------------------------------------

test('[o3d-anu8] an OPERATOR-ASSERTED credit-note sync row does NOT silence the missing-evidence finding', () => {
  const rows = cleanRows()
  rows.salesOrders = [{ ...rows.salesOrders[0], status: 'REFUNDED', refundStatus: 'FULL' }]
  rows.refunds = [{ ...rows.refunds[0], accountingCreditNoteId: null }]
  rows.syncLogs = rows.syncLogs.filter((log) => log.referenceType !== 'SalesOrderRefund')
  rows.accountingEvents = rows.accountingEvents.filter(
    (event) => event.sourceEntityType !== 'SalesOrderRefund' || event.type !== 'CREDIT_NOTE',
  )
  rows.syncLogs.push({
    id: 'sync-refund-credit-note-asserted',
    connector: 'xero',
    type: 'CREDIT_NOTE',
    status: 'SYNCED',
    referenceType: 'SalesOrderRefund',
    referenceId: 'refund-1',
    externalTransactionId: 'credit-note-typed-in',
    settlementBasis: 'OPERATOR_ASSERTION',
    payload: { _idempotencyKey: 'sales-order-refund:refund-1:credit-note:asserted' },
  })

  const codes = evaluateAccountingReconciliationRows(rows).map((finding) => finding.code)

  assert.equal(codes.includes('terminal_refunded_order_missing_credit_note_evidence'), true,
    'an assertion is not evidence, and over-reporting is the safe direction for this report')
})

test('[o3d-anu8] the identical row written back by the connector still silences it', () => {
  // The fence in the other direction — otherwise the test above would pass against a version that
  // simply stopped believing SYNCED rows at all.
  const rows = cleanRows()
  rows.salesOrders = [{ ...rows.salesOrders[0], status: 'REFUNDED', refundStatus: 'FULL' }]
  rows.refunds = [{ ...rows.refunds[0], accountingCreditNoteId: null }]
  rows.syncLogs = rows.syncLogs.filter((log) => log.referenceType !== 'SalesOrderRefund')
  rows.accountingEvents = rows.accountingEvents.filter(
    (event) => event.sourceEntityType !== 'SalesOrderRefund' || event.type !== 'CREDIT_NOTE',
  )
  rows.syncLogs.push({
    id: 'sync-refund-credit-note-real',
    connector: 'xero',
    type: 'CREDIT_NOTE',
    status: 'SYNCED',
    referenceType: 'SalesOrderRefund',
    referenceId: 'refund-1',
    externalTransactionId: 'credit-note-1',
    settlementBasis: null,
    payload: { _idempotencyKey: 'sales-order-refund:refund-1:credit-note:real' },
  })

  const codes = evaluateAccountingReconciliationRows(rows).map((finding) => finding.code)

  assert.equal(codes.includes('terminal_refunded_order_missing_credit_note_evidence'), false)
})

test('[o3d-1e7sl D6] a missing-evidence finding is silenced ONLY by a sync row the connector put there - one row per standing', () => {
  // The reading is `workSlotStanding`: the row must hold the slot (PENDING / PROCESSING / SYNCED) AND not be an
  // operator's claim. Over-reporting is the safe direction for this report: a spurious "check this" costs a look.
  type Case = { name: string; standing: string; over: Record<string, unknown>; silences: boolean }
  const cases: Case[] = [
    { name: 'CONFIRMED_POSTED', standing: 'CONFIRMED_POSTED', over: { status: 'SYNCED', externalTransactionId: 'cn-1', settlementBasis: null }, silences: true },
    { name: 'LIVE_WORK (PENDING)', standing: 'LIVE_WORK', over: { status: 'PENDING', externalTransactionId: null, settlementBasis: null }, silences: true },
    { name: 'ASSERTED_POSTED', standing: 'ASSERTED_POSTED', over: { status: 'SYNCED', externalTransactionId: 'cn-typed', settlementBasis: 'OPERATOR_ASSERTION' }, silences: false },
    { name: 'UNKNOWN (FAILED)', standing: 'UNKNOWN', over: { status: 'FAILED', externalTransactionId: null, settlementBasis: null }, silences: false },
    { name: 'ASSERTED_NOT_POSTED', standing: 'ASSERTED_NOT_POSTED', over: { status: 'CANCELLED', externalTransactionId: null, settlementBasis: 'OPERATOR_ASSERTION' }, silences: false },
    { name: 'PROVEN_NOT_POSTED', standing: 'PROVEN_NOT_POSTED', over: { status: 'CANCELLED', externalTransactionId: null, settlementBasis: null, abandonedBeforeRemoteCall: true }, silences: false },
    // THE PRODUCER-SIDE HOLD'S SHADOW is a DIFFERENT standing from the orphan-sweep row above (PROVEN_NOT_POSTED) and gets the OPPOSITE
    // answer here: the shadow is the record that IMS saw the obligation and deliberately did not produce it (another writer owns the
    // operation in this phase), so it is not "missing". The two rows differ only in settlementBasis, which isolates the rule.
    { name: 'SHADOW (HELD_SHADOW)', standing: 'SHADOW_NOT_SENT_BY_IMS', over: { status: 'CANCELLED', externalTransactionId: null, settlementBasis: 'HELD_SHADOW', abandonedBeforeRemoteCall: true }, silences: true },
  ]
  let silenced = 0
  for (const c of cases) {
    const rows = cleanRows()
    rows.salesOrders = [{ ...rows.salesOrders[0], status: 'REFUNDED', refundStatus: 'FULL' }]
    rows.refunds = [{ ...rows.refunds[0], accountingCreditNoteId: null }]
    rows.syncLogs = rows.syncLogs.filter((log) => log.referenceType !== 'SalesOrderRefund')
    rows.accountingEvents = rows.accountingEvents.filter(
      (event) => event.sourceEntityType !== 'SalesOrderRefund' || event.type !== 'CREDIT_NOTE',
    )
    const log = {
      id: 'sync-refund-cn', connector: 'xero', type: 'CREDIT_NOTE', referenceType: 'SalesOrderRefund', referenceId: 'refund-1',
      abandonedBeforeRemoteCall: null as boolean | null,
      payload: { _idempotencyKey: 'sales-order-refund:refund-1:credit-note:x' },
      ...c.over,
    } as AccountingReconciliationRows['syncLogs'][number]
    rows.syncLogs.push(log)
    const standing = ledgerStanding({
      status: log.status, externalTransactionId: log.externalTransactionId,
      settlementBasis: log.settlementBasis, abandonedBeforeRemoteCall: log.abandonedBeforeRemoteCall ?? null,
    })
    console.log(`# D6 precondition: ${c.name}: standing ${standing}`)
    assert.equal(standing, c.standing, `fixture is not the standing it names: ${c.name}`)
    const codes = evaluateAccountingReconciliationRows(rows).map((finding) => finding.code)
    assert.equal(!codes.includes('terminal_refunded_order_missing_credit_note_evidence'), c.silences, c.name)
    if (c.silences) silenced += 1
  }
  console.log(`# D6 cases: ${cases.length}; silencing: ${silenced}`)
  assert.ok(silenced > 0 && silenced < cases.length)
})

test('[o3d-1e7sl D6] "Posted event has no external ID" says whose POST it was - one case per mirror standing', () => {
  const cases: Array<{ name: string; postBasis: string | null | undefined; standing: string; suffix: RegExp | null }> = [
    { name: 'CONNECTOR', postBasis: 'CONNECTOR', standing: 'CONFIRMED', suffix: null },
    { name: 'SYNC_LOG_BACKFILL', postBasis: 'SYNC_LOG_BACKFILL', standing: 'CONFIRMED', suffix: null },
    { name: 'OPERATOR_ASSERTION', postBasis: 'OPERATOR_ASSERTION', standing: 'ASSERTED', suffix: /marked POSTED on an operator's assertion, not verified against the ledger/ },
    { name: 'NULL (unrecorded)', postBasis: null, standing: 'UNRECORDED', suffix: /how it came to be POSTED was never recorded/ },
    { name: 'absent (fixture predates the column)', postBasis: undefined, standing: 'UNRECORDED', suffix: /never recorded/ },
  ]
  for (const c of cases) {
    const rows = cleanRows()
    rows.accountingEvents.push({
      id: 'event-no-id', type: 'DAILY_BATCH_GROUP_B', sourceEntityType: 'DailyBatch', sourceEntityId: 'B-2026-04-25',
      businessDate: B_DATE, status: 'POSTED', idempotencyKey: 'event-no-id-key', externalSystem: 'xero', externalId: null,
      ...(c.postBasis === undefined ? {} : { postBasis: c.postBasis }),
    })
    const finding = evaluateAccountingReconciliationRows(rows).find((f) => f.code === 'posted_event_without_external_id')
    assert.ok(finding, c.name)
    assert.equal((finding.details as { postStanding?: string }).postStanding, c.standing, c.name)
    assert.match(finding.message, /^Posted accounting event event-no-id has no external ID/)
    if (c.suffix) assert.match(finding.message, c.suffix, c.name)
    else assert.equal(finding.message, 'Posted accounting event event-no-id has no external ID', `${c.name}: a confirmed post needs no qualifier`)
  }
  // And a non-POSTED event with no id is not this finding at all.
  const rows = cleanRows()
  rows.accountingEvents.push({
    id: 'event-pending', type: 'DAILY_BATCH_GROUP_B', sourceEntityType: 'DailyBatch', sourceEntityId: 'B-2026-04-26',
    businessDate: B_DATE, status: 'PENDING', idempotencyKey: 'event-pending-key', externalSystem: 'xero', externalId: null,
  })
  assert.equal(evaluateAccountingReconciliationRows(rows).some((f) => f.accountingEventId === 'event-pending' && f.code === 'posted_event_without_external_id'), false)
})

// --- o3d-11rf r4: the VOID mirrors nobody can classify, ASKED FOR RATHER THAN SIFTED OUT ---

/**
 * o3d-11rf r4 (Codex r4, HIGH) — WHERE THIS RULE LIVES NOW, AND THEREFORE WHERE IT IS PROVED.
 *
 * Round 3 paired unclassified VOID mirrors against live sync rows IN THIS FILE, over the two general
 * pages the report already loads. Both are `ORDER BY <date> DESC LIMIT 10,000` — a bound imposed on a
 * broad load with the filter that decides relevance applied afterwards — so the OLDEST victims, which
 * are the only kind this warning has, were dropped before the pairing that would have named them.
 *
 * The rule is now a JOIN. That moves the whole of it into PostgreSQL, and a rule that lives in SQL
 * cannot honestly be proved by fixtures handed to a TypeScript function: a double could only show the
 * shape of a string. So the shapes that must and must not be reported — the scope tuple, the live
 * statuses, an explained void, a row that already carries a document id — are proved against a real
 * database in tests/db/reconciliation-void-mirror-contradictions.test.ts, together with the over-cap
 * case that is the point of the change.
 *
 * WHAT IS LEFT HERE IS THE TWO THINGS THAT ARE STILL THIS FILE'S: that the statement is ISSUED and is
 * the fixed one (a report that never asks cannot find anything, however right the SQL is), and that
 * what comes back is TURNED INTO FINDINGS honestly — including the truncation finding, without which
 * a short list would silently mean the same thing as a complete one.
 *
 * The evaluator deliberately does NOT re-apply the rule to what the query returns. A second filter
 * here would mask a widened predicate in the SQL — the mutation that kills nothing because an
 * adjacent guard accounted for the case — and would leave two spellings of one rule to drift apart.
 */

function contradiction(overrides: Partial<VoidMirrorContradictionFixture> = {}): VoidMirrorContradictionFixture {
  return {
    accountingEventId: 'event-void',
    connector: 'xero',
    syncType: 'SALES_INVOICE',
    referenceType: 'SalesOrder',
    referenceId: 'order-1',
    idempotencyKey: 'xero:SALES_INVOICE:SalesOrder:order-1',
    syncLogIds: ['sync-live'],
    syncLogStatuses: ['PENDING'],
    ...overrides,
  }
}

type VoidMirrorContradictionFixture = {
  accountingEventId: string
  connector: string | null
  syncType: string
  referenceType: string
  referenceId: string
  idempotencyKey: string
  syncLogIds: string[]
  syncLogStatuses: string[]
}

function voidMirrorFindings(contradictions: AccountingReconciliationRows['voidMirrorContradictions']) {
  const rows = cleanRows()
  rows.voidMirrorContradictions = contradictions
  return evaluateAccountingReconciliationRows(rows)
    .filter((finding) => finding.code.startsWith('void_mirror_basis_unknown'))
}

/** The collector double, capturing the one statement the contradiction query issues. */
/**
 * o3d-bnp6: the report now issues TWO raw statements — the void-mirror contradictions and the
 * unmirrored sync rows — so a capture that kept "the last one" and answered every call with the same
 * canned rows would depend on the order `Promise.all` happens to call them in, and would hand one
 * statement's rows to the other. Each statement is recognised by the CTE it defines and answered
 * with its own rows; an unrecognised statement fails loudly rather than being answered at all.
 */
const RAW_STATEMENT_MARKERS = {
  contradiction: /\bcontradiction AS \(/,
  unmirrored: /\bunmirrored AS \(/,
} as const
type RawStatement = keyof typeof RAW_STATEMENT_MARKERS

async function captureRawStatements(results: Partial<Record<RawStatement, unknown[]>> = {}) {
  const captured = new Map<RawStatement, { sql: string; values: unknown[] }>()
  const client = {
    salesOrder: { async findMany() { return [] } },
    shipment: { async findMany() { return [] } },
    salesOrderRefund: { async findMany() { return [] } },
    accountingSyncLog: { async findMany() { return [] } },
    accountingEvent: { async findMany() { return [] } },
    accountingEventLog: { async findMany() { return [] } },
    async $queryRaw(strings: TemplateStringsArray, ...values: unknown[]) {
      const sql = strings.join('?')
      const matched = (Object.keys(RAW_STATEMENT_MARKERS) as RawStatement[])
        .filter((name) => RAW_STATEMENT_MARKERS[name].test(sql))
      assert.equal(matched.length, 1, `every raw statement the report issues is one this capture knows: ${sql.slice(0, 120)}`)
      assert.ok(!captured.has(matched[0]), `and each is issued once: ${matched[0]}`)
      captured.set(matched[0], { sql, values })
      return results[matched[0]] ?? []
    },
  }

  const rows = await collectAccountingReconciliationRows(client, {
    lookbackDays: 30,
    toDate: new Date('2026-08-20T00:00:00.000Z'),
  })
  return { rows, captured }
}

async function captureContradictionQuery(result: unknown[] = []) {
  const { rows, captured } = await captureRawStatements({ contradiction: result })
  const statement = captured.get('contradiction')
  assert.ok(statement, 'the contradiction query is issued at all — a report that never asks finds nothing')
  return { rows, sql: statement.sql, values: statement.values }
}

async function captureUnmirroredQuery(result: unknown[] = []) {
  const { rows, captured } = await captureRawStatements({ unmirrored: result })
  const statement = captured.get('unmirrored')
  assert.ok(statement, 'the unmirrored-sync-row query is issued at all — a report that never asks finds nothing')
  return { rows, sql: statement.sql, values: statement.values }
}

test('o3d-bnp6: the unmirrored-row statement filters, then orders OLDEST first, then bounds', async () => {
  const { sql, values } = await captureUnmirroredQuery()
  const where = sql.indexOf('NOT EXISTS')
  const order = sql.search(/FROM unmirrored\s+ORDER BY "createdAt" ASC, "syncLogId" ASC\s+LIMIT/)
  assert.notEqual(where, -1, 'the statement asks whether an event exists')
  assert.notEqual(order, -1, 'the page is ordered oldest first, ties on id, and only then bounded')
  assert.ok(where < order, 'filter first, bound afterwards — a bound reached before the filter is the defect this replaced')
  assert.match(sql, /\(count\(\*\) OVER \(\)\)::int AS "totalUnmirrored"/, 'the total is counted by the same statement')

  // Every list the statement filters on is a parameter taken from the constant that means it.
  assert.deepEqual(values[0], [...MIRRORED_ACCOUNTING_SYNC_TYPES], 'mirrored types only')
  assert.deepEqual(values[1], ['PENDING', 'PROCESSING'], 'work owed, at any age')
  assert.deepEqual(values[2], ['SYNCED', 'FAILED'], 'finished work, inside the lookback')
  assert.equal(values[3], reconciliationLookbackDate(30, new Date('2026-08-20T00:00:00.000Z')).toISOString(),
    'the lookback is the report\'s own, sent as an unambiguous UTC instant')
  assert.equal(values.at(-1), MAX_UNMIRRORED_SYNC_LOGS, 'and the bound is the one the truncation finding names')
  assert.equal(values.length, 5, 'and there is nothing else in it to reason about')
})

test('o3d-bnp6: the unmirrored total comes from the same statement, and zero rows means zero', async () => {
  const empty = await captureUnmirroredQuery([])
  assert.deepEqual(empty.rows.unmirroredSyncLogs, { rows: [], total: 0 })

  const row = { ...unmirroredRow('sync-9'), totalUnmirrored: 9 }
  const one = await captureUnmirroredQuery([row])
  assert.equal(one.rows.unmirroredSyncLogs?.total, 9, 'the count is carried off the row')
  assert.equal(one.rows.unmirroredSyncLogs?.rows.length, 1)
  assert.ok(!('totalUnmirrored' in (one.rows.unmirroredSyncLogs?.rows[0] ?? {})),
    'and stripped from the row, so it cannot ride into a finding as a fact about that sync log')
})

/**
 * WHERE EACH PARAMETER SITS IN THE STATEMENT, named rather than counted at each use. The positions
 * are the order the `${}` holes appear in the template, so inserting a parameter renumbers every one
 * after it — which is how the three blank-test patterns arriving first (o3d-11rf r10) pushed the two
 * list parameters along. `assertParameterPositions` below reads them back off a real capture, so a
 * renumbering that these constants did not follow fails ONCE, here, instead of silently turning every
 * assertion that uses them into an assertion about the wrong value.
 */
const PAYLOAD_KEY_BLANK_PARAMETER = 0
const PAYLOAD_DATE_BLANK_PARAMETER = 1
/** o3d-11rf r11: the four case-fold substitution parameters, `from`/`to` in table order. */
const FOLD_EXCEPTION_PARAMETERS = [2, 3, 4, 5]
const STATUSES_PARAMETER = 6
const TYPES_PARAMETER = 7
const EXTERNAL_ID_BLANK_PARAMETER = 8

test('o3d-11rf r10: the statement’s parameters are where the assertions below say they are', async () => {
  const { values } = await captureContradictionQuery()

  assert.equal(values.length, 10,
    'ten holes in the template: three blank patterns, four fold substitutions, two lists and the bound')
  assert.equal(typeof values[PAYLOAD_KEY_BLANK_PARAMETER], 'string')
  assert.equal(typeof values[PAYLOAD_DATE_BLANK_PARAMETER], 'string')
  for (const at of FOLD_EXCEPTION_PARAMETERS) assert.equal(typeof values[at], 'string')
  assert.ok(Array.isArray(values[STATUSES_PARAMETER]), 'the statuses are the first list')
  assert.ok(Array.isArray(values[TYPES_PARAMETER]), 'the types are the second')
  assert.equal(typeof values[EXTERNAL_ID_BLANK_PARAMETER], 'string')
  assert.equal(typeof values.at(-1), 'number', 'and the bound is last')
})

test('o3d-11rf r4: the contradictions are ASKED FOR, by a statement with no date bound in it', async () => {
  // THE FINDING, STATED AS AN ASSERTION. The subjects of this warning are older than any lookback by
  // definition — a settlement made before the column existed, a row written by hand. A statement that
  // carried a date bound, or that ordered a general page and filtered afterwards, would drop exactly
  // them. So: the join is the filter, and nothing narrows it by time.
  const { sql } = await captureContradictionQuery()

  assert.match(sql, /FROM "accounting_events" e/, 'the events are one side')
  assert.match(sql, /FROM "accounting_sync_logs" l/, 'and the live sync rows are the other')
  assert.match(sql, /e\."status" = 'VOID'/)
  assert.match(sql, /e\."voidBasis" IS NULL/, 'only the voids NO WRITER EXPLAINED')
  assert.match(sql, /l\."externalTransactionId" IS NULL OR l\."externalTransactionId" COLLATE "C" ~ \?/,
    'and only sync rows that hold no document id — a row that has one describes a document that exists')

  assert.ok(!/businessDate|createdAt|syncedAt|fromDate/.test(sql),
    'NO date bound anywhere in the statement: the oldest victim is the one this exists to find')
})

test('o3d-11rf r4: the scope joined on is the mirror scope, all four parts of it', async () => {
  const { sql } = await captureContradictionQuery()

  // Named individually rather than by counting join clauses: dropping any one of them widens the
  // rule to name a document the operator has no reason to look at, next to one they do.
  assert.match(sql, /l\."connector"\s+= e\."externalSystem"/)
  assert.match(sql, /l\."type"\s+= e\."type"/)
  assert.match(sql, /l\."referenceType" = e\."sourceEntityType"/)
  assert.match(sql, /l\."referenceId"\s+= e\."sourceEntityId"/)
})

/**
 * o3d-11rf r9 (Codex r9, HIGH) — AND THE SCOPE IS NOT THE IDENTITY.
 *
 * These are STATEMENT-shape assertions and they are the weaker half on purpose: what the join
 * actually selects is proved against PostgreSQL in tests/db/reconciliation-void-mirror-contradictions,
 * because only a database can answer which rows a join pairs. What is asserted here is that the
 * ownership clause is IN the statement at all, and that the derivation spells the same three key
 * forms `mirroredAccountingEventIdempotencyKeys` spells — a reader deleting the ownership clause to
 * "simplify the join" has to argue with this first.
 */
test('o3d-11rf r9: and the ownership clause is joined on too, by the mirror key itself', async () => {
  const { sql, values } = await captureContradictionQuery()

  assert.match(sql, /e\."idempotencyKey" = ANY\(l\."mirrorKeys"\)/,
    'the event must be the one THIS row derives, not one about the same document')

  // The three key forms, by their literal prefixes and their part order.
  assert.match(sql, /'accounting-sync:' \|\| n\."connector" \|\| ':' \|\| n\."type" \|\| ':' \|\| n\."payloadKey"/,
    'the payload key form')
  assert.match(sql, /'accounting-sync-log:' \|\| n\."connector" \|\| ':' \|\| n\."syncLogId"/,
    'the sync-log id form')
  assert.match(sql, /n\."referenceType"\s*\n?\s*\|\| ':' \|\| n\."referenceId" \|\| ':' \|\| n\."payloadDate"/,
    'and the legacy date form, which is the one the recommendation named by hand')

  // buildAccountingEventIdempotencyKey's normalisation, per part, with the blank-part guard.
  assert.match(sql, /\[\^a-z0-9\._:-\]\+/, 'the allowed character class is the builder\'s')
  assert.match(sql, /nullif\(regexp_replace/, 'and a part that normalises to blank makes its key NULL')

  // A row whose type is not mirrored has no mirror, so it is not in the live set at all.
  assert.match(sql, /l\."type"::text = ANY\(\?::text\[\]\)/, 'the mirrored types are a parameter')
  assert.deepEqual(values[TYPES_PARAMETER], [...MIRRORED_ACCOUNTING_SYNC_TYPES],
    'and it is the ONE list, not a copy that can fall behind it')
})

/**
 * o3d-11rf r10 (Codex r10, HIGH) — THE BLANK TEST IS JAVASCRIPT'S, AND IT IS ENUMERATED HERE FROM THE
 * ENGINE RATHER THAN TYPED OUT.
 *
 * The defect this replaces: the statement asked `btrim(text)`, which strips ORDINARY SPACES ONLY, for
 * a question `stringValue` answers with `.trim()`. A `_idempotencyKey` of one TAB was therefore
 * PRESENT to SQL and ABSENT to TypeScript, the two derivations took different branches, and the row
 * ended with no mirror key at all.
 *
 * WHY THE SET IS DERIVED HERE. Spelling the 25 characters out in the test and comparing them with the
 * 25 spelled out in the query would prove only that one person typed the same list twice. What has to
 * be true is that the list IS `String.prototype.trim`'s, so it is taken from the running engine — and
 * if a future JavaScript trims one more character, this goes red rather than the two spellings
 * quietly parting company.
 *
 * WHAT IT CANNOT SHOW is what PostgreSQL does with the pattern. That is a fact about a database and
 * it is proved against one in tests/db/reconciliation-void-mirror-contradictions, over every one of
 * these characters and over the near-misses that separate this spelling from the plausible wrong ones.
 */
function everyCharacterJavaScriptTrims(): string[] {
  const characters: string[] = []
  for (let point = 0; point <= 0x10ffff; point++) {
    if (point >= 0xd800 && point <= 0xdfff) continue
    const character = String.fromCodePoint(point)
    if (character.trim() === '') characters.push(character)
  }
  return characters
}

test('o3d-11rf r10: the blank test the statement sends IS JavaScript trim(), character for character', async () => {
  const trimmable = everyCharacterJavaScriptTrims()

  // THE PREMISE, ASSERTED BEFORE ANYTHING IS CONCLUDED FROM IT: this set is not the ASCII one, which
  // is the entire finding. A `btrim(text)` that handled it would make the rest of this test vacuous.
  assert.ok(trimmable.includes('\t'), 'tab is trimmable — the character Codex named')
  assert.ok(trimmable.includes('\u00a0') && trimmable.includes('\ufeff') && trimmable.includes('\u3000'),
    'and so are NBSP, the BOM and an ideographic space — none of which btrim(text) touches')
  assert.equal(trimmable.includes('\u0085'), false, 'NEL is NOT trimmable, whatever a ctype-driven class says')
  assert.equal(trimmable.includes('\u200b'), false, 'nor is a zero-width space')

  const { sql, values } = await captureContradictionQuery()

  // The pattern is read back OUT of the statement's own parameters, so this is an assertion about
  // what production sends and not about a constant that happens to sit beside it.
  const sent = [values[PAYLOAD_KEY_BLANK_PARAMETER], values[PAYLOAD_DATE_BLANK_PARAMETER], values[EXTERNAL_ID_BLANK_PARAMETER]]
  assert.deepEqual(sent, [ECMASCRIPT_BLANK_PATTERN, ECMASCRIPT_BLANK_PATTERN, ECMASCRIPT_BLANK_PATTERN],
    'all three blank tests in the statement ask the same question, and it is the exported one')

  // `[\s\S]` rather than `.` with the `s` flag: the alternation CONTAINS a newline and a CR, and the
  // flag is not available at this tsconfig target.
  const match = /^\^\(\?:([\s\S]*)\)\*\$$/.exec(ECMASCRIPT_BLANK_PATTERN)
  assert.ok(match, 'the pattern is an anchored repetition of an alternation — anything else is a different rule')
  const alternatives = match[1].split('|')
  assert.equal(alternatives.length, trimmable.length,
    'one alternative per trimmable character, no duplicates and none invented')
  assert.deepEqual([...alternatives].sort(), [...trimmable].sort(),
    'and they are exactly the characters the engine trims')

  // AN ALTERNATION OF WHOLE CHARACTERS, NOT A CLASS. Every database in this estate is SQL_ASCII, where
  // a bracket expression or a btrim character set is a set of BYTES: it would eat U+0085 and chew
  // U+201A to nothing. Asserted on the spelling because the consequence is asserted in the DB suite.
  assert.ok(!/\[\[:space:\]\]|\\s/.test(ECMASCRIPT_BLANK_PATTERN),
    'no ctype-driven class: PostgreSQL disagrees with JavaScript about NBSP and about NEL')
  // Over the EXECUTABLE statement with its `--` prose stripped out, because the prose beside the
  // predicates names `btrim` in order to say why it is gone.
  const executable = sql.replace(/--[^\n]*/g, '')
  assert.ok(/!~ \?/.test(executable), 'the comment stripper left the predicates behind — it is not eating the statement')
  assert.ok(!/btrim/.test(executable), 'and no btrim left in the statement — that spelling is the defect')

  assert.match(sql, /l\."payload" ->> '_idempotencyKey' !~ \?/, 'the payload token is tested with it')
  assert.match(sql, /l\."payload" ->> 'date' !~ \?/, 'the legacy date is too')
})

/**
 * o3d-11rf r11 (Codex r11, HIGH) — CASE, AND THE PROOF THAT THE SET OF EXCEPTIONS IS THE WHOLE SET.
 *
 * TypeScript lowercases with `toLowerCase()` (Unicode); the statement lowercases with PostgreSQL
 * `lower()`, which on this estate's SQL_ASCII / C-ctype databases folds `A`-`Z` and touches nothing
 * else. Rounds 9, 10 and 11 have now all been the same shape — a SQL derivation drifting from the
 * TypeScript one — so this test does not patch the instance. It CLOSES the class for case, by
 * walking every code point of the running engine and asserting that the set on which the two
 * foldings can still produce different KEYS is exactly the table the statement substitutes.
 *
 * WHY A CLOSED SET EXISTS AT ALL, and it is the fact that makes this tractable. After folding, the
 * normaliser collapses every run of characters outside `[a-z0-9._:-]` to one `-`. A folding
 * difference can therefore only reach the key when one side produces a character INSIDE that
 * alphabet and the other does not; case mappings never produce digits or punctuation, so that means
 * an ASCII LETTER. The walk below finds the two characters for which that is true and asserts there
 * is no third — so the next Unicode, or the next JavaScript, is caught HERE rather than in a review.
 *
 * WHAT IT CANNOT SHOW is that PostgreSQL's `lower()` really is the ASCII-only fold modelled here.
 * That is a fact about a database and it is proved against one, over every character, in
 * tests/db/reconciliation-void-mirror-contradictions.
 */
const ASCII_ONLY_FOLD = (value: string) => value.replace(/[A-Z]/g, (character) => character.toLowerCase())

/** The normalisation `buildAccountingEventIdempotencyKey` applies to ONE part, with the fold swapped out. */
function normalisePart(value: string, fold: (value: string) => string): string {
  return fold(value.trim()).replace(/[^a-z0-9._:-]+/g, '-').replace(/^-+|-+$/g, '')
}

test('o3d-11rf r11: the fold exceptions the statement substitutes are the WHOLE set, over every code point', async () => {
  // EVERY CODE POINT, in the two positions that behave differently: standalone (where a difference can
  // empty the part and kill the whole key) and embedded (where it merely produces a different key).
  const disagreeing: Array<[string, string]> = []
  for (let point = 1; point <= 0x10ffff; point++) {
    if (point >= 0xd800 && point <= 0xdfff) continue
    const character = String.fromCodePoint(point)
    const differs = [character, `a${character}b`].some(
      (token) => normalisePart(token, (v) => v.toLowerCase()) !== normalisePart(token, ASCII_ONLY_FOLD),
    )
    if (differs) disagreeing.push([character, character.toLowerCase()])
  }

  // THE CLOSURE. Not "the two we know about are in the set" — that the set has nothing else in it.
  assert.deepEqual(disagreeing, [
    ['İ', 'i̇'],
    ['K', 'k'],
  ], 'exactly two characters in all of Unicode can make these two foldings build different keys')

  // AND THE STATEMENT SUBSTITUTES EXACTLY THOSE, read back OUT of the parameters production sends —
  // not off the constant sitting beside them.
  const { values } = await captureContradictionQuery()
  const sent = FOLD_EXCEPTION_PARAMETERS.map((at) => values[at] as string)
  assert.deepEqual(sent, ASCII_FOLD_EXCEPTION_PARAMETERS,
    'the four substitution parameters are the exported table, flattened')
  assert.deepEqual(
    [[sent[0], sent[1]], [sent[2], sent[3]]].sort(),
    [...disagreeing].sort(),
    'and the exported table IS the set this walk just derived from the engine',
  )

  // NOT VACUOUS: each substitution must be the character's own JavaScript lowercase, or the statement
  // would be replacing one wrong answer with another.
  for (const [character, lowercase] of disagreeing) {
    assert.equal(character.toLowerCase(), lowercase, 'the replacement is toLowerCase()’s own answer')
    assert.notEqual(ASCII_ONLY_FOLD(character), lowercase,
      'and an ASCII-only fold does NOT reach it — which is the entire finding')
  }
})

test('o3d-11rf r11: the fold is applied to the SUBSTITUTED value, and no bare lower() survives', async () => {
  const { sql } = await captureContradictionQuery()
  const executable = sql.replace(/--[^\n]*/g, '')
  assert.ok(/lower\(/.test(executable), 'the comment stripper left the statement behind')

  // ORDER IS THE WHOLE POINT: substitute, THEN fold. Folding first would hand `lower()` the very
  // characters it gets wrong, and replacing afterwards would never find them.
  assert.match(executable, /lower\(replace\(replace\(part\."?value"?,\s*\?,\s*\?\),\s*\?,\s*\?\) COLLATE "C"\)/,
    'lower() is applied to a doubly-substituted part, with both replacements inside it')
  assert.ok(!/lower\(part\.value\)/.test(executable),
    'and no bare lower(part.value) is left anywhere — that spelling IS the defect')

  // The collapse reads the FOLDED value, not the raw one: a substitution the normaliser never sees
  // would be a fix that changes nothing.
  assert.match(executable, /regexp_replace\(regexp_replace\(folded\.value COLLATE "C",/,
    'the collapse consumes the folded value')
})

/**
 * o3d-11rf r12 (Codex r12, HIGH) — THE PIN IS INSIDE THE CALL, AND THAT IS THE WHOLE FIX.
 *
 * `lower()` resolves the collation of its ARGUMENT. `lower(x COLLATE "C")` therefore folds ASCII on
 * every installation; `lower(x) COLLATE "C"` labels the collation of the RESULT and folds with the
 * database's locale exactly as before. Both parse, neither warns, and on a tr-TR database only one
 * of them returns `i` for `I` — which is measured against a real Turkish database in
 * tests/db/reconciliation-void-mirror-contradictions.
 *
 * WHAT THIS TEST CAN AND CANNOT SHOW. It is a spelling assertion: that the statement production
 * issues carries the pin, and carries it in the position that works. What the pin DOES is a fact
 * about PostgreSQL and is proved against one. Both halves are needed — a behavioural proof on one
 * database cannot stop the next edit from moving the `COLLATE` two characters to the right.
 */
test('o3d-11rf r12: the collation pin is on the ARGUMENT of the fold, not on its result', async () => {
  const { sql } = await captureContradictionQuery()
  const executable = sql.replace(/--[^\n]*/g, '')
  assert.ok(/lower\(/.test(executable), 'the comment stripper left the statement behind')

  assert.equal(COLLATION_PIN, 'COLLATE "C"',
    'the pin is the built-in C collation, which exists whatever the database encoding is')

  // THE FOLD, WITH THE PIN INSIDE THE CLOSING PAREN OF lower(). The statement wraps across lines, so
  // this reads over newlines deliberately — the property is the nesting, not the layout.
  const fold = /lower\(replace\(replace\(part\."?value"?,[\s\S]*?\) COLLATE "C"\)/
  assert.match(executable, fold, 'the fold pins its ARGUMENT — inside the call, where lower() reads it')

  // THE MISPLACEMENT, NAMED AND REFUSED: the same expression with the pin one paren to the right.
  // It parses, it warns about nothing, and it labels a fold that has already happened.
  assert.ok(!/lower\(replace\(replace\(part\."?value"?,[\s\S]*?\)\)\s*COLLATE/.test(executable),
    'and the pin is NOT outside lower(), where it would label the result of a locale-decided fold')

  // The other collation-sensitive operations, named one at a time rather than counted, because
  // dropping any single one of them re-opens the dependency on its own.
  assert.match(executable, /regexp_replace\(folded\.value COLLATE "C"/, 'the collapse pins its input')
  assert.match(executable, /l\."externalTransactionId" COLLATE "C" ~ \?/,
    'and the one blank test whose operand is a COLUMN pins it too — a column carries the collation '
    + 'it was declared with, and a nondeterministic one makes ~ throw rather than answer')

  // AND THE TWO jsonb BLANK TESTS ARE DELIBERATELY UNPINNED. `->>` yields the database default
  // collation, which PostgreSQL will not let be nondeterministic; and writing the pin here without
  // parentheses would land it on the KEY NAME, because COLLATE binds tighter than `->>`.
  assert.match(executable, /l\."payload" ->> '_idempotencyKey' !~ \?/, 'the payload token, unpinned')
  assert.ok(!/->> '[^']*' COLLATE/.test(executable),
    'and never `->> \'k\' COLLATE "C"`, which PostgreSQL parses as collating the key name')

  // THREE PINS AND NO MORE — so a fourth appearing somewhere this test does not name cannot pass
  // unnoticed, and so the count is a claim about the whole statement rather than three greps.
  assert.equal((executable.match(/COLLATE "C"/g) ?? []).length, 3,
    'the fold, the collapse, and the one blank test whose operand is a column — and nothing else')
})

test('o3d-11rf r4: the bound is applied AFTER the grouping, and it is the stated one', async () => {
  const { sql, values } = await captureContradictionQuery()

  // THE SHAPE OF THE DEFECT, PINNED. `LIMIT` before the filter is the bug; `LIMIT` after the grouped
  // join is the fix. Both positions are asserted FOUND before they are compared — an unmatched
  // indexOf returns -1, which is less than every real index and would make this pass for the exact
  // reason it exists to catch.
  const groupBy = sql.indexOf('GROUP BY')
  const limit = sql.indexOf('LIMIT')
  const where = sql.indexOf('WHERE')
  assert.notEqual(where, -1, 'the statement filters')
  assert.notEqual(groupBy, -1, 'and groups the pairs onto their event')
  assert.notEqual(limit, -1, 'and is bounded')
  assert.ok(where < groupBy && groupBy < limit,
    'filter, then group, then bound — a bound reached before the filter is the defect this replaced')

  // AND THE PAGE IS ORDERED BEFORE IT IS BOUNDED. Asserted on the STATEMENT, not on the rows that
  // come back, and that is a repair rather than a preference: deleting this `ORDER BY` killed no
  // database test, because the grouped plan happens to emit its rows in group-key order and would
  // have gone on doing so until a row count or a version changed the plan. The rows can only ever
  // show what one planner did once; what has to be true is that the statement ASKS. Without it the
  // bound takes whatever the plan reached first, and an operator working a truncated list across
  // runs would be handed a different 500 each time and never reach the end of it.
  //
  // MATCHED AGAINST THE OUTER SELECT BY NAME, not by looking for the first `ORDER BY` in the
  // statement. The first one is inside `array_agg(... ORDER BY ...)`, which sits before the GROUP BY
  // — so an index comparison against it was red whatever the query did, and the mutation that was
  // supposed to prove this assertion was killed by a test that could not pass either way.
  assert.match(sql, /FROM contradiction\s+ORDER BY "accountingEventId"\s+LIMIT/,
    'the page taken off the grouped set is ordered by event id and only then bounded — the same 500 every run')

  assert.equal(values.at(-1), MAX_VOID_MIRROR_CONTRADICTIONS,
    'the bound is a parameter, and it is the one the truncation finding names')
  assert.deepEqual(values[STATUSES_PARAMETER], ['PENDING', 'PROCESSING'],
    'and the live statuses are parameters too, so the constant is the single spelling of that set')
})

test('o3d-11rf r4: the bound is DERIVED from what the run view shows, not a number someone picked', () => {
  // A MUTATION SURVIVOR, REPAIRED. Widening this constant to 1,000 killed nothing: the over-cap test
  // sizes its fixture from the constant, so the constant moved and the fixture moved with it. That
  // test proves the BEHAVIOUR at the bound and cannot also prove the bound, because the argument for
  // the bound is a RELATIONSHIP rather than a magnitude — past the number of findings a run will
  // render, one more contradiction is a row written and never read, and the exact count in the
  // truncation finding is the better thing to hand the operator. So the relationship is the assertion.
  assert.equal(MAX_VOID_MIRROR_CONTRADICTIONS, MAX_RECONCILIATION_FINDINGS_PER_RUN,
    'the bound is the number of findings the run view will display at all; a literal here has to argue with this')
})

test('o3d-11rf r4: the total comes from the same statement, and zero rows means zero', async () => {
  const empty = await captureContradictionQuery([])
  assert.deepEqual(empty.rows.voidMirrorContradictions, { rows: [], total: 0 },
    'no rows is not "unknown": the window count only exists where a row does')

  const one = await captureContradictionQuery([{ ...contradiction(), totalContradictions: 7 }])
  assert.equal(one.rows.voidMirrorContradictions?.total, 7, 'the count is carried off the row')
  assert.equal(one.rows.voidMirrorContradictions?.rows.length, 1)
  assert.ok(!('totalContradictions' in (one.rows.voidMirrorContradictions?.rows[0] ?? {})),
    'and stripped from the row, so a per-row count cannot be mistaken for this document’s sync rows')
})

test('o3d-11rf r4: a contradiction is reported with both sides named', () => {
  const findings = voidMirrorFindings({ rows: [contradiction()], total: 1 })

  assert.equal(findings.length, 1)
  assert.equal(findings[0].code, 'void_mirror_basis_unknown_with_live_sync_row')
  assert.equal(findings[0].severity, 'warning', 'unclassifiable is not the same as known-broken')
  assert.equal(findings[0].accountingEventId, 'event-void', 'keyed to the row that must be repaired')
  assert.deepEqual(findings[0].details, {
    connector: 'xero',
    syncType: 'SALES_INVOICE',
    referenceType: 'SalesOrder',
    referenceId: 'order-1',
    syncLogIds: ['sync-live'],
    syncLogStatuses: ['PENDING'],
    idempotencyKey: 'xero:SALES_INVOICE:SalesOrder:order-1',
  }, 'so the judgement can be made without opening the audit tables')
})

test('o3d-11rf r4: one finding per VOID mirror, naming every row whose work it blocks', () => {
  const findings = voidMirrorFindings({
    rows: [contradiction({ syncLogIds: ['sync-live', 'sync-live-2'], syncLogStatuses: ['PENDING', 'PROCESSING'] })],
    total: 1,
  })

  assert.equal(findings.length, 1, 'one per mirror, not one per sync row')
  assert.match(findings[0].message, /2 live sync row\(s\)/, 'and the count in the message is of those rows')
  assert.deepEqual((findings[0].details as { syncLogIds: string[] }).syncLogIds, ['sync-live', 'sync-live-2'])
  assert.deepEqual((findings[0].details as { syncLogStatuses: string[] }).syncLogStatuses, ['PENDING', 'PROCESSING'])
})

test('o3d-11rf r4: a truncated list SAYS SO, with the exact number that did not fit', () => {
  // A silently short list is the original defect one level up: the operator reads three findings and
  // has no way to know there are nine hundred. The count is exact because it was taken by the same
  // statement over the same snapshot as the page.
  const rows = [contradiction({ accountingEventId: 'event-a' }), contradiction({ accountingEventId: 'event-b' })]
  const findings = voidMirrorFindings({ rows, total: 917 })

  assert.equal(findings.length, 3, 'the two that fit, plus the fact that they are not all of them')
  const truncated = findings.find((f) => f.code === 'void_mirror_basis_unknown_contradictions_truncated')
  assert.ok(truncated, 'the truncation is a finding of its own, not a note inside another one')
  assert.equal(truncated.severity, 'warning')
  assert.deepEqual(truncated.details, { reported: 2, total: 917, limit: MAX_VOID_MIRROR_CONTRADICTIONS })
  assert.match(truncated.message, /917/, 'the number is in the message, where an operator reads it')
})

test('o3d-11rf r4: a COMPLETE list carries no truncation finding — that is what makes it readable', () => {
  // The fence in the other direction. Without it the truncation finding could be emitted always, and
  // "the list is complete" would stop meaning anything.
  const rows = [contradiction({ accountingEventId: 'event-a' }), contradiction({ accountingEventId: 'event-b' })]
  const codes = voidMirrorFindings({ rows, total: 2 }).map((f) => f.code)
  assert.deepEqual(codes, [
    'void_mirror_basis_unknown_with_live_sync_row',
    'void_mirror_basis_unknown_with_live_sync_row',
  ])

  assert.deepEqual(voidMirrorFindings({ rows: [], total: 0 }), [], 'and nothing to report reports nothing')
})

test('o3d-11rf r4: a dataset that was NOT READ reports nothing, rather than a clean bill', () => {
  // `voidMirrorContradictions` absent means the collector never asked — a pure-evaluator fixture, or
  // a caller that could not. Reporting zero contradictions there would be vouching for a check that
  // never ran. It must also NOT fall back to pairing the general pages: that fallback is the defect.
  const rows = cleanRows()
  rows.accountingEvents = [{
    id: 'event-void',
    type: 'SALES_INVOICE',
    sourceEntityType: 'SalesOrder',
    sourceEntityId: 'order-1',
    businessDate: A1_DATE,
    status: 'VOID',
    idempotencyKey: 'xero:SALES_INVOICE:SalesOrder:order-1',
    externalSystem: 'xero',
    externalId: null,
    voidBasis: null,
  }]
  rows.syncLogs = [{
    id: 'sync-live',
    connector: 'xero',
    type: 'SALES_INVOICE',
    status: 'PENDING',
    referenceType: 'SalesOrder',
    referenceId: 'order-1',
    externalTransactionId: null,
    payload: null,
    settlementBasis: null,
  }]
  assert.equal(rows.voidMirrorContradictions, undefined)

  const codes = evaluateAccountingReconciliationRows(rows).map((finding) => finding.code)
  assert.equal(codes.includes('void_mirror_basis_unknown_with_live_sync_row'), false,
    'the in-memory pairing over the capped pages is gone, and nothing may quietly reinstate it')
})

// ---------------------------------------------------------------------------------------------
// o3d-11rf r5 (Codex r4, HIGH) — THE ROW THAT SAYS THE LIST IS SHORT, DROPPED FOR BEING ONE ROW TOO MANY
// ---------------------------------------------------------------------------------------------

/**
 * WHAT CODEX FOUND, AND WHY THE r4 TESTS COULD NOT SEE IT. r3 bounded the contradiction query at the
 * number of findings the run view renders, so that nothing is written that cannot be read — and then
 * appended the truncation warning AFTER that loop. A truncating run therefore produces 501 findings
 * for a 500-finding page, and the row most likely to be left out is the one whose entire content is
 * "the list you are reading is incomplete". Every r4 test stopped at the evaluator's in-memory array,
 * where all 501 are present; the loss happens later, in the reader.
 *
 * SO THESE TESTS GO THROUGH PERSISTENCE AND THE CAPPED READER, and assert the thing an operator can
 * actually do: look at a run and tell whether what they are reading is all of it.
 *
 * The double pages by insertion order. PostgreSQL does not even do that — one `createMany` in one
 * transaction gives every finding the same `createdAt`, so `ORDER BY "createdAt" ASC LIMIT 500`
 * returns whichever 500 the plan emits, which is why the remedy could not be an ordering. That half
 * is proved where it can be, against a real database, in
 * tests/db/reconciliation-void-mirror-contradictions.test.ts.
 */

function reportOf(findings: AccountingReconciliationFinding[]): AccountingReconciliationReport {
  return {
    checkedAt: '2026-09-08T12:00:00.000Z',
    fromDate: '2026-06-10T12:00:00.000Z',
    toDate: '2026-09-08T12:00:00.000Z',
    findings,
    summary: {
      total: findings.length,
      warning: findings.filter((finding) => finding.severity === 'warning').length,
      critical: findings.filter((finding) => finding.severity === 'critical').length,
    },
  }
}

async function persistAndReload(findings: AccountingReconciliationFinding[]) {
  const { client } = persistenceClient()
  await persistAccountingReconciliationReport(reportOf(findings), client as never)
  const [withFindings] = await listAccountingReconciliationRuns(client as never, { limit: 10, includeFindings: true })
  const [listedOnly] = await listAccountingReconciliationRuns(client as never, { limit: 10 })
  return { withFindings, listedOnly }
}

test('o3d-11rf r5: over the cap the reader drops the truncation FINDING, and the run still says the list is short', async () => {
  // THE PREMISE, ASSERTED RATHER THAN ASSUMED. A full contradiction page is exactly the display cap,
  // so the warning about it is the 501st finding of a 500-finding page. If this stops being true the
  // test below stops being about anything, so it is checked first.
  const rows = cleanRows()
  const dropped = 417
  rows.voidMirrorContradictions = {
    rows: Array.from({ length: MAX_VOID_MIRROR_CONTRADICTIONS }, (_unused, index) => contradiction({
      accountingEventId: `event-${index}`,
      referenceId: `order-${index}`,
    })),
    total: MAX_VOID_MIRROR_CONTRADICTIONS + dropped,
  }
  const findings = evaluateAccountingReconciliationRows(rows)
  assert.equal(findings.length, MAX_RECONCILIATION_FINDINGS_PER_RUN + 1,
    'the run overflows the reader by exactly the truncation warning — that is the whole defect')

  const { withFindings, listedOnly } = await persistAndReload(findings)

  // THE LOSS, MADE VISIBLE. Every finding was written; the reader hands back a page one short, and
  // the row it left behind is the one that was supposed to prove the page complete.
  assert.equal(withFindings.findings?.length, MAX_RECONCILIATION_FINDINGS_PER_RUN, 'the page is capped')
  assert.equal(withFindings._count?.findings, MAX_RECONCILIATION_FINDINGS_PER_RUN + 1, 'and one row did not fit in it')
  assert.equal(
    withFindings.findings?.some((finding) => finding.code === VOID_MIRROR_CONTRADICTIONS_TRUNCATED),
    false,
    'the warning is the row that fell off — a short list otherwise indistinguishable from a complete one',
  )

  // AND WHAT THE OPERATOR CAN STILL SEE. Recorded on the run, so no findings page can drop it.
  const truncations = withFindings.truncations as AccountingReconciliationTruncation[]
  assert.equal(truncations.length, 1, 'the run names the one thing that was truncated')
  assert.equal(truncations[0].code, VOID_MIRROR_CONTRADICTIONS_TRUNCATED)
  assert.deepEqual(truncations[0].details, {
    reported: MAX_VOID_MIRROR_CONTRADICTIONS,
    total: MAX_VOID_MIRROR_CONTRADICTIONS + dropped,
    limit: MAX_VOID_MIRROR_CONTRADICTIONS,
  }, 'with the exact count, not "there may be more"')
  assert.match(truncations[0].message, new RegExp(String(MAX_VOID_MIRROR_CONTRADICTIONS + dropped)),
    'and the number where an operator reads it, so the run row needs no finding to be legible')

  // THE CHEAP LIST VIEW TOO — the one that asks for no findings at all, which a sentinel finding
  // could never have reached however it was ordered or budgeted.
  assert.equal(listedOnly.findings, undefined, 'this reader asks for no findings')
  assert.deepEqual(listedOnly.truncations, withFindings.truncations, 'and is still told the report is incomplete')
})

test('o3d-11rf r5: the row-cap sentinel is lifted onto the run as well, not only the contradiction one', async () => {
  // THE OTHER SENTINEL WITH THE SAME PROPERTY. `reconciliation_row_cap_reached` describes the
  // completeness of the report and competes for the same 500 slots as the findings it qualifies. It
  // is pushed before the loops rather than after, which saves it in an array — and saves it nowhere
  // in PostgreSQL, where the findings of a run share one `createdAt` and the page is whatever the
  // plan emits. Placed last here to model that page, since insertion order is all the double has.
  const capReached: AccountingReconciliationFinding = {
    severity: 'warning',
    code: RECONCILIATION_ROW_CAP_REACHED,
    message: 'Accounting reconciliation reached the 10000 row cap for salesOrders; report may be incomplete',
    details: { dataset: 'salesOrders', scanned: 10_000, limit: 10_000 },
  }
  const filler: AccountingReconciliationFinding[] = Array.from(
    { length: MAX_RECONCILIATION_FINDINGS_PER_RUN },
    (_unused, index) => ({
      severity: 'warning' as const,
      code: 'source_shipment_without_event',
      message: `no mirrored event ${index}`,
      details: { index },
    }),
  )

  const { withFindings } = await persistAndReload([...filler, capReached])

  assert.equal(
    withFindings.findings?.some((finding) => finding.code === RECONCILIATION_ROW_CAP_REACHED),
    false,
    'the page dropped it, exactly as it drops the contradiction warning',
  )
  const truncations = withFindings.truncations as AccountingReconciliationTruncation[]
  assert.deepEqual(truncations.map((entry) => entry.code), [RECONCILIATION_ROW_CAP_REACHED],
    'and the run carries it, so "10,000 rows were scanned and this is a partial answer" survives the cap')
  assert.deepEqual(truncations[0].details, { dataset: 'salesOrders', scanned: 10_000, limit: 10_000 })
})

test('o3d-11rf r5: a run with nothing truncated records [], which is not the same as recording nothing', async () => {
  // THE FENCE IN THE OTHER DIRECTION, AND THE ONE THAT MAKES THE COLUMN WORTH READING. `[]` means
  // asked and answered: this run was complete. NULL is reserved for a run written before the column
  // existed, whose completeness nobody recorded — and a reader that treats those alike is back to
  // the defect, believing a short list because nothing said otherwise.
  const findings = evaluateAccountingReconciliationRows(cleanRows())
  assert.deepEqual(findings, [], 'the clean fixture truncates nothing, so there is nothing to lift')

  const { withFindings, listedOnly } = await persistAndReload(findings)

  assert.deepEqual(withFindings.truncations, [], 'recorded, and empty')
  assert.deepEqual(listedOnly.truncations, [], 'on the cheap list view too')
  assert.notEqual(withFindings.truncations, null, 'never null: null is a run that never said')
  assert.notEqual(withFindings.truncations, undefined)
})

test('o3d-11rf r5: only truncation sentinels are lifted — the run is not a second copy of the findings', async () => {
  // Without this the column would fill with ordinary defects on any large run and stop being the
  // short, exact statement about completeness that a reader can trust at a glance.
  const findings = evaluateAccountingReconciliationRows(cleanRows())
  const ordinary: AccountingReconciliationFinding = {
    severity: 'critical',
    code: 'posted_event_without_external_id',
    message: 'a posted row with no document id',
    details: { eventId: 'event-1' },
  }
  const { withFindings } = await persistAndReload([...findings, ordinary])

  assert.deepEqual(withFindings.truncations, [],
    'a defect in the DATA is not a statement about the completeness of the report')
  assert.equal(withFindings._count?.findings, 1, 'and it is still persisted as a finding, where it belongs')
})

/**
 * o3d-11rf r6 (Codex r5, HIGH) — THE READING ITSELF, ONCE, WHERE EVERY READER GETS IT FROM.
 *
 * The r5 column carries a three-way meaning and r5 left every reader to remember it. These tests are
 * about the function that reading now goes through, so a reader that uses it cannot conflate NULL
 * with `[]`, and a reader that does not use it is the only remaining way to get it wrong — which is
 * a thing a grep can find.
 */
test('o3d-11rf r6: NULL is unknown completeness and [] is proven completeness, and they are not the same value', async () => {
  const unrecorded = readReconciliationCompleteness(null)
  assert.equal(unrecorded.state, 'unknown')
  assert.equal(unrecorded.state === 'unknown' && unrecorded.reason, 'not-recorded')
  assert.equal(unrecorded.truncations, null, 'there is no array to mistake for an empty one')

  // A column Prisma was never asked for arrives as `undefined`, not `null`. Same claim, same answer.
  assert.equal(readReconciliationCompleteness(undefined).state, 'unknown')

  const recorded = readReconciliationCompleteness([])
  assert.equal(recorded.state, 'complete',
    'a run that recorded [] said something, and it is not the same thing as saying nothing')
  assert.deepEqual(recorded.truncations, [])
})

test('o3d-11rf r6: a recorded truncation is read back with its code, message and details', async () => {
  const completeness = readReconciliationCompleteness([
    { code: RECONCILIATION_ROW_CAP_REACHED, message: '10000 rows scanned', details: { dataset: 'salesOrders' } },
    { code: VOID_MIRROR_CONTRADICTIONS_TRUNCATED, message: '917 found, 500 reported', details: { total: 917 } },
  ])

  assert.equal(completeness.state, 'truncated',
    'a truncated run is proven INCOMPLETE — also not a clean run')
  assert.deepEqual(completeness.truncations?.map((entry) => entry.code),
    [RECONCILIATION_ROW_CAP_REACHED, VOID_MIRROR_CONTRADICTIONS_TRUNCATED])
  assert.deepEqual(completeness.truncations?.[1].details, { total: 917 })
})

test('o3d-11rf r6: a payload the reader cannot parse is unknown, and never complete', async () => {
  // THE FAIL-CLOSED DIRECTION. The column is `Json?`, so a row can hold a shape this reader does not
  // recognise — a future writer's format, or a corrupted value. None of these prove a run was
  // complete, and the one answer that must never come back is `complete`.
  for (const raw of [
    {},                                        // an object rather than an array
    { truncated: true },                       // something that LOOKS like a completeness claim
    'none',                                    // a string
    0,                                         // a number, where 0 might be read as "no truncations"
    [null],                                    // an array with a hole in it
    [[]],                                      // an array of arrays
    [{ code: 'x' }],                           // an entry with no message
    [{ message: 'x' }],                        // an entry with no code
    [{ code: '', message: 'x' }],              // an entry whose code says nothing
    [{ code: 1, message: 'x' }],               // an entry whose code is the wrong type
    [{ code: 'a', message: 'a' }, 'not-an-entry'], // one good entry does not carry a bad one
  ]) {
    const completeness = readReconciliationCompleteness(raw)
    assert.equal(completeness.state, 'unknown', `${JSON.stringify(raw)} proves nothing about completeness`)
    assert.equal(completeness.state === 'unknown' && completeness.reason, 'unreadable',
      'and is distinguishable from an honestly-silent predecessor row')
  }
})

test('o3d-11rf r6: what a persisted run records is what the reader reads back', async () => {
  // THE JOIN BETWEEN THE TWO HALVES. The writer lifts sentinels onto the run; the reader interprets
  // the column. If either changes shape without the other, this fails — which is the only thing
  // holding `reconciliationTruncations` and `readReconciliationCompleteness` to the same format.
  const truncating: AccountingReconciliationFinding = {
    severity: 'warning',
    code: RECONCILIATION_ROW_CAP_REACHED,
    message: 'Accounting reconciliation reached the 10000 row cap for salesOrders; report may be incomplete',
    details: { dataset: 'salesOrders', scanned: 10_000, limit: 10_000 },
  }

  const { withFindings } = await persistAndReload([truncating])
  const completeness = readReconciliationCompleteness(withFindings.truncations)
  assert.equal(completeness.state, 'truncated')
  assert.deepEqual(completeness.truncations?.map((entry) => entry.code), [RECONCILIATION_ROW_CAP_REACHED])

  const { withFindings: clean } = await persistAndReload([])
  assert.equal(readReconciliationCompleteness(clean.truncations).state, 'complete',
    'and a run with nothing to report reads back as proven complete, not as unknown')
})

test('o3d-11rf r6: the list reader hands out the reading, so its callers cannot re-derive it wrongly', async () => {
  // THE OTHER READER OF THE SAME COLUMN. /api/admin/accounting/reconciliation/runs serialises what
  // this function returns straight to its caller. It drew no conclusion of its own, which made it
  // correct and made it the next place the NULL-versus-[] rule could be missed. It now cannot be:
  // the answer travels with the row.
  const { client } = persistenceClient()
  const capReached: AccountingReconciliationFinding = {
    severity: 'warning',
    code: RECONCILIATION_ROW_CAP_REACHED,
    message: 'Accounting reconciliation reached the 10000 row cap for salesOrders; report may be incomplete',
    details: { dataset: 'salesOrders', scanned: 10_000, limit: 10_000 },
  }
  await persistAccountingReconciliationReport(reportOf([capReached]), client as never)
  const [listed] = await listAccountingReconciliationRuns(client as never, { limit: 10 })

  assert.equal(listed.completeness.state, 'truncated')
  assert.deepEqual(listed.completeness.truncations?.map((entry) => entry.code), [RECONCILIATION_ROW_CAP_REACHED])
  assert.deepEqual(listed.truncations, [{
    code: RECONCILIATION_ROW_CAP_REACHED,
    message: capReached.message,
    details: capReached.details,
  }], 'the raw column is still there, because the run view renders these messages')
})

test('o3d-11rf r6: a run row the list reader finds with no completeness recorded is unknown, not clean', async () => {
  // A row written by the predecessor binary, reached through the reader an operator's run list uses.
  const client = {
    accountingReconciliationRun: {
      create: async () => { throw new Error('not used') },
      findMany: async () => [
        { id: 'legacy-run', fromDate: null, toDate: null, status: 'COMPLETED', totalCount: 0,
          warningCount: 0, criticalCount: 0, createdAt: new Date('2026-05-01T10:00:00.000Z'),
          truncations: null, _count: { findings: 0 } },
      ],
    },
    accountingReconciliationFinding: {
      createMany: async () => ({ count: 0 }),
      findUnique: async () => null,
      update: async () => { throw new Error('not used') },
    },
  }

  const [listed] = await listAccountingReconciliationRuns(client as never, { limit: 10 })

  assert.equal(listed.completeness.state, 'unknown',
    'zero findings and a NULL column is a run nobody checked, not a run with nothing wrong')
})

test('[shadow readers] a document whose posting was recorded as a SHADOW is not reported as missing its mirrored event; a posting never recorded still is', () => {
  // The hold never mirrors an event for a shadow, so "no event" is the expected shape of a shadowed batch. Control: the same order with
  // NO row for the batch is still reported, and so is an orphan-sweep row (same shape, no HELD_SHADOW basis).
  const without = (extra: Array<Record<string, unknown>>) => {
    const rows = cleanRows()
    rows.syncLogs = rows.syncLogs.filter((log) => log.id !== 'sync-a1' && log.id !== 'sync-a2')
    rows.accountingEvents = rows.accountingEvents.filter((event) => !String(event.type).startsWith('DAILY_BATCH_REVENUE') && !String(event.type).startsWith('DAILY_BATCH_INVENTORY'))
    for (const row of extra) rows.syncLogs.push(row as AccountingReconciliationRows['syncLogs'][number])
    return evaluateAccountingReconciliationRows(rows).map((finding) => finding.code)
  }
  const batch = (id: string, type: string, referenceId: string, settlementBasis: string | null) => ({
    id, connector: 'xero', type, status: 'CANCELLED', referenceType: 'DailyBatch', referenceId, externalTransactionId: null,
    settlementBasis, abandonedBeforeRemoteCall: true, payload: { date: '2026-04-24' },
  })
  const shadows = [batch('s-a1', 'DAILY_BATCH_REVENUE_DEFERRAL', 'A1-2026-04-24', 'HELD_SHADOW'), batch('s-a2', 'DAILY_BATCH_INVENTORY_ALLOC', 'A2-2026-04-24', 'HELD_SHADOW')]
  const orphans = [batch('o-a1', 'DAILY_BATCH_REVENUE_DEFERRAL', 'A1-2026-04-24', null), batch('o-a2', 'DAILY_BATCH_INVENTORY_ALLOC', 'A2-2026-04-24', null)]
  const none = without([])
  const shadowed = without(shadows)
  const orphaned = without(orphans)
  console.log(`# without-event findings: none=${none.filter((c) => c.endsWith('_without_event')).length} shadow=${shadowed.filter((c) => c.endsWith('_without_event')).length} orphan=${orphaned.filter((c) => c.endsWith('_without_event')).length}`)
  assert.ok(none.includes('source_order_revenue_deferral_without_event') && none.includes('source_order_inventory_allocation_without_event'), 'CONTROL: no row at all is reported')
  assert.ok(orphaned.includes('source_order_revenue_deferral_without_event'), 'CONTROL: an orphan-sweep row is not a shadow')
  assert.equal(shadowed.includes('source_order_revenue_deferral_without_event'), false)
  assert.equal(shadowed.includes('source_order_inventory_allocation_without_event'), false)
})

// ───────────────────────── a SHADOW is not covering evidence: it is HELD and UNVERIFIED ─────────────────────────

function refundedOrderRows(syncRows: Array<Record<string, unknown>>, opts: { cancelled?: boolean } = {}) {
  const rows = cleanRows()
  rows.salesOrders = [{ ...rows.salesOrders[0], status: opts.cancelled ? 'CANCELLED' : 'REFUNDED', refundStatus: 'FULL' }]
  rows.refunds = [{ ...rows.refunds[0], accountingCreditNoteId: null, accountingRetrySyncs: null }]
  rows.syncLogs = rows.syncLogs.filter((log) => log.referenceType !== 'SalesOrderRefund')
  rows.accountingEvents = rows.accountingEvents.filter((event) => event.sourceEntityType !== 'SalesOrderRefund')
  for (const row of syncRows) rows.syncLogs.push(row as AccountingReconciliationRows['syncLogs'][number])
  return rows
}
const refundRow = (type: string, over: Record<string, unknown>) => ({
  id: `sync-${type}-${String(over.status)}-${String(over.settlementBasis)}`, connector: 'xero', type, referenceType: 'SalesOrderRefund', referenceId: 'refund-1',
  payload: { _idempotencyKey: `sales-order-refund:refund-1:${type}` }, ...over,
})
const SHADOW_ROW = { status: 'CANCELLED', externalTransactionId: null, settlementBasis: 'HELD_SHADOW', abandonedBeforeRemoteCall: true }
const LIVE_ROW = { status: 'SYNCED', externalTransactionId: 'doc-1', settlementBasis: null }

test('[shadow evidence] a refund whose ONLY credit-note / reversal rows are shadows is reported HELD (warning), not covered and not missing', () => {
  const findings = evaluateAccountingReconciliationRows(refundedOrderRows([refundRow('CREDIT_NOTE', SHADOW_ROW), refundRow('COGS_REVERSAL', SHADOW_ROW)]))
  const byCode = (code: string) => findings.filter((finding) => finding.code === code)
  console.log(`# shadow-only refund findings: ${findings.map((f) => `${f.code}:${f.severity}`).join(', ')}`)
  assert.equal(byCode('terminal_refunded_order_credit_note_held_shadow').length, 1)
  assert.equal(byCode('terminal_refunded_order_credit_note_held_shadow')[0]!.severity, 'warning')
  assert.equal(byCode('terminal_refunded_order_reversal_held_shadow').length, 1)
  assert.equal(byCode('terminal_refunded_order_missing_credit_note_evidence').length, 0, 'it is not MISSING: IMS saw the obligation and deliberately did not produce it')
  assert.equal(byCode('terminal_refunded_order_missing_reversal_evidence').length, 0)
  assert.match(byCode('terminal_refunded_order_credit_note_held_shadow')[0]!.message, /HELD as a shadow/)
})

test('[shadow evidence] CONTROLS: no row at all is MISSING (critical); a live row is covered (no finding of either kind)', () => {
  const none = evaluateAccountingReconciliationRows(refundedOrderRows([])).map((f) => f.code)
  assert.ok(none.includes('terminal_refunded_order_missing_credit_note_evidence'))
  assert.ok(none.includes('terminal_refunded_order_missing_reversal_evidence'))
  assert.ok(!none.some((code) => code.endsWith('_held_shadow')))
  const live = evaluateAccountingReconciliationRows(refundedOrderRows([refundRow('CREDIT_NOTE', LIVE_ROW), refundRow('COGS_REVERSAL', LIVE_ROW)])).map((f) => f.code)
  assert.deepEqual(live.filter((code) => code.startsWith('terminal_refunded_order')), [])
})

test('[shadow evidence] a live row BESIDE a shadow covers the obligation; a shadow does not hide a missing leg', () => {
  const both = evaluateAccountingReconciliationRows(refundedOrderRows([
    refundRow('CREDIT_NOTE', SHADOW_ROW), refundRow('CREDIT_NOTE', { ...LIVE_ROW, id: 'live-cn' }), refundRow('COGS_REVERSAL', LIVE_ROW),
  ])).map((f) => f.code)
  assert.deepEqual(both.filter((code) => code.startsWith('terminal_refunded_order')), [], 'the live row wins over the shadow')
  // credit note shadowed, reversal missing: the credit note is held, the reversal is still MISSING
  const mixed = evaluateAccountingReconciliationRows(refundedOrderRows([refundRow('CREDIT_NOTE', SHADOW_ROW)])).map((f) => f.code)
  assert.ok(mixed.includes('terminal_refunded_order_credit_note_held_shadow'))
  assert.ok(mixed.includes('terminal_refunded_order_missing_reversal_evidence'))
})

test('[shadow evidence] a cancelled order whose reversal is only a shadow is HELD, not covered; with no row it is still critical', () => {
  const shadowed = evaluateAccountingReconciliationRows(refundedOrderRows([refundRow('COGS_REVERSAL', SHADOW_ROW)], { cancelled: true }))
  assert.deepEqual(shadowed.filter((f) => f.code.startsWith('terminal_cancelled_order')).map((f) => [f.code, f.severity]), [['terminal_cancelled_order_reversal_held_shadow', 'warning']])
  const none = evaluateAccountingReconciliationRows(refundedOrderRows([], { cancelled: true }))
  assert.deepEqual(none.filter((f) => f.code.startsWith('terminal_cancelled_order')).map((f) => [f.code, f.severity]), [['terminal_cancelled_order_missing_reversal_evidence', 'critical']])
})

test('[shadow evidence] an orphan-sweep row (CANCELLED, no HELD_SHADOW basis) is NOT a shadow: still missing', () => {
  const codes = evaluateAccountingReconciliationRows(refundedOrderRows([refundRow('CREDIT_NOTE', { ...SHADOW_ROW, settlementBasis: null })])).map((f) => f.code)
  assert.ok(codes.includes('terminal_refunded_order_missing_credit_note_evidence'))
  assert.ok(!codes.includes('terminal_refunded_order_credit_note_held_shadow'))
})

// o3d-gzfm: the reconciliation ask covered only the LATEST A2 pass's batch.
test('o3d-gzfm: an EARLIER A2 pass with no mirrored event is reported; a mirrored one is neither missing nor an orphan', () => {
  const EARLIER_A2 = 'A2-2026-04-20-0ddba115'
  const rows = persistedRefRows()
  rows.salesOrders[0] = {
    ...rows.salesOrders[0],
    allocationBatchPasses: [
      { amount: 5, syncLogId: 'log-early', connector: 'xero', accountCode: '631', batchRef: EARLIER_A2, at: '2026-04-20T01:00:00.000Z' },
      { amount: 5, syncLogId: 'log-late', connector: 'xero', accountCode: '631', batchRef: A2_REF, at: '2026-04-24T01:00:00.000Z' },
    ],
  }
  const noEvent = (r: AccountingReconciliationRows) => evaluateAccountingReconciliationRows(r)
    .filter((f) => f.code === 'source_order_inventory_allocation_without_event')
  const missing = noEvent(rows)
  assert.equal(missing.length, 1, 'the earlier pass is reported')
  assert.equal((missing[0].details as { batchReferenceId?: string }).batchReferenceId, EARLIER_A2)

  // Mirrored: no finding, and the event is not an orphan (its key joined the source keys).
  const mirrored = {
    ...rows,
    accountingEvents: [
      ...rows.accountingEvents,
      { ...rows.accountingEvents.find((e) => e.type === 'DAILY_BATCH_INVENTORY_ALLOC')!, id: 'event-early', sourceEntityId: EARLIER_A2 },
    ],
  }
  const findings = evaluateAccountingReconciliationRows(mirrored)
  assert.equal(findings.filter((f) => f.code === 'source_order_inventory_allocation_without_event').length, 0)
  assert.equal(
    findings.filter((f) => /without_source|orphan/i.test(f.code) && JSON.stringify(f).includes(EARLIER_A2)).length,
    0,
    'the earlier pass\'s healthy event is not reported as an orphan',
  )
})

test('o3d-gzfm: an earlier A2 pass dated before the window start is not asked about', () => {
  const rows = persistedRefRows()
  rows.historicalBatchCutoff = new Date('2026-04-22T00:00:00.000Z')
  rows.salesOrders[0] = {
    ...rows.salesOrders[0],
    allocationBatchPasses: [
      { amount: 5, syncLogId: 'log-early', connector: 'xero', accountCode: '631', batchRef: 'A2-2026-04-20-0ddba115', at: '2026-04-20T01:00:00.000Z' },
    ],
  }
  assert.equal(
    evaluateAccountingReconciliationRows(rows).filter((f) => f.code === 'source_order_inventory_allocation_without_event').length,
    0,
  )
})

test('o3d-gzfm R1: an earlier A2 pass that raised no journal by design has no event to be missing', () => {
  const rows = persistedRefRows()
  rows.salesOrders[0] = {
    ...rows.salesOrders[0],
    allocationBatchPasses: [
      { amount: 0, syncLogId: null, connector: 'xero', accountCode: '631', batchRef: 'A2-2026-04-20-0ddba115', at: '2026-04-20T01:00:00.000Z' },
      { amount: 5, syncLogId: 'log-late', connector: 'xero', accountCode: '631', batchRef: A2_REF, at: '2026-04-24T01:00:00.000Z' },
    ],
  }
  assert.equal(
    evaluateAccountingReconciliationRows(rows).filter((f) => f.code === 'source_order_inventory_allocation_without_event').length,
    0,
  )
})

// ---------------------------------------------------------------------------------------------
// duplicate_external_reference across the page boundary. The sync-log page is `createdAt DESC
// LIMIT n`, so a pair with one member off it was never reported. The duplicate question is now
// asked over the whole eligible set, paged by reference with the open group carried across pages.
// ---------------------------------------------------------------------------------------------

type DupLog = ReturnType<typeof invoiceSyncLog> & { createdAt: number }

/** The small subset of Prisma `where` the keyset position uses: equality, `gt`, `gte` and `OR`. Anything else throws. */
function matchesPosition(log: DupLog, clause: Record<string, unknown>): boolean {
  return Object.entries(clause).every(([field, condition]) => {
    if (field === 'OR') return (condition as Record<string, unknown>[]).some((branch) => matchesPosition(log, branch))
    const value = log[field as 'id' | 'connector' | 'externalTransactionId']
    if (typeof condition === 'string') return value === condition
    const { gt, gte, ...other } = condition as { gt?: string; gte?: string }
    assert.deepEqual(other, {}, `unexpected condition on ${field}`)
    return gt !== undefined ? value > gt : value >= (gte as string)
  })
}

function pagedSyncLogClient(all: DupLog[], newestPageCap: number) {
  const byReference = [...all].sort((a, b) => (
    a.connector.localeCompare(b.connector)
    || a.externalTransactionId.localeCompare(b.externalTransactionId)
    || a.id.localeCompare(b.id)
  ))
  const none = async () => []
  return {
    salesOrder: { findMany: none },
    shipment: { findMany: none },
    salesOrderRefund: { findMany: none },
    accountingEvent: { findMany: none },
    accountingEventLog: { findMany: none },
    async $queryRaw() { return [] },
    accountingSyncLog: {
      async findMany(args: { orderBy: unknown; take: number; where: { AND?: Array<Record<string, unknown>> } }) {
        if (!Array.isArray(args.orderBy)) {
          // The capped newest-first page: stands in for the 10,000-row cap at a size a test can build.
          return [...all].sort((a, b) => b.createdAt - a.createdAt).slice(0, newestPageCap)
        }
        // Keyset page: apply the position clauses the collector adds after `eligible` and the not-null one.
        const rest = byReference.filter((log) => (args.where.AND ?? []).slice(2).every((clause) => matchesPosition(log, clause)))
        return rest.slice(0, args.take)
      },
    },
  }
}

test('a duplicate sync-log pair split across the capped page is still reported', async () => {
  // Two creates sharing DUP-1 on different orders: one is the newest row, one the oldest, so with a
  // page of 2 the pair is split by the cap.
  const all: DupLog[] = [
    { ...invoiceSyncLog('log-a', 'SALES_INVOICE', 'order-a', 'DUP-1'), createdAt: 1 },
    { ...invoiceSyncLog('log-b', 'SALES_INVOICE', 'order-1', 'OK-1'), createdAt: 2 },
    { ...invoiceSyncLog('log-c', 'SALES_INVOICE', 'order-2', 'OK-2'), createdAt: 3 },
    { ...invoiceSyncLog('log-d', 'SALES_INVOICE', 'order-d', 'DUP-1'), createdAt: 4 },
  ]
  const client = pagedSyncLogClient(all, 2)
  const rows = await collectAccountingReconciliationRows(client, { duplicateReferencePageSize: 2 })
  assert.deepEqual(rows.syncLogs.map((log) => log.id).sort(), ['log-c', 'log-d'])

  const found = duplicateReferenceFindings(rows, 'xero|DUP-1')
  assert.equal(found.length, 1)
  assert.deepEqual((found[0].details as { syncLogIds: string[] }).syncLogIds, ['log-a', 'log-d'])
})

test('a create and its revision straddling a keyset page boundary are still not a duplicate', async () => {
  const all: DupLog[] = [
    { ...invoiceSyncLog('log-1', 'SALES_INVOICE', 'order-1', 'AAA'), createdAt: 1 },
    { ...invoiceSyncLog('log-2', 'SALES_INVOICE', 'order-2', 'INV-9'), createdAt: 2 },
    { ...invoiceSyncLog('log-3', 'SALES_INVOICE_UPDATE', 'order-2', 'INV-9'), createdAt: 3 },
    { ...invoiceSyncLog('log-4', 'SALES_INVOICE', 'order-3', 'ZZZ'), createdAt: 4 },
  ]
  const rows = await collectAccountingReconciliationRows(pagedSyncLogClient(all, 10), {
    duplicateReferencePageSize: 2,
  })
  assert.deepEqual(rows.duplicateSyncLogReferences, [])
})

test('a duplicate group spanning three keyset pages is reported once with every member', async () => {
  const all: DupLog[] = ['log-1', 'log-2', 'log-3', 'log-4', 'log-5'].map((id, i) => ({
    ...invoiceSyncLog(id, 'SALES_INVOICE', `order-${i}`, 'DUP-2'),
    createdAt: i,
  }))
  const rows = await collectAccountingReconciliationRows(pagedSyncLogClient(all, 10), {
    duplicateReferencePageSize: 2,
  })
  assert.equal(rows.duplicateSyncLogReferences?.length, 1)
  assert.deepEqual(rows.duplicateSyncLogReferences?.[0].logIds, ['log-1', 'log-2', 'log-3', 'log-4', 'log-5'])
})

test('the keyset walk seeks past its cursor and crosses from one connector to the next without losing or repeating a row', async () => {
  // Two connectors, and references that sort BEFORE the first connector's cursor on the second: a single lower bound on the reference would drop them.
  const log = (id: string, connector: string, reference: string, createdAt: number): DupLog => (
    { ...invoiceSyncLog(id, 'SALES_INVOICE', `order-${id}`, reference), connector, createdAt }
  )
  const all: DupLog[] = [
    log('a1', 'quickbooks', 'MMM', 1), log('a2', 'quickbooks', 'ZZZ', 2), log('a3', 'quickbooks', 'ZZZ', 3),
    log('b1', 'xero', 'AAA', 4), log('b2', 'xero', 'AAA', 5), log('b3', 'xero', 'BBB', 6),
  ]
  for (const pageSize of [1, 2, 3, 4, 6]) {
    const rows = await collectAccountingReconciliationRows(pagedSyncLogClient(all, 10), { duplicateReferencePageSize: pageSize })
    assert.deepEqual(
      rows.duplicateSyncLogReferences?.map((entry) => entry.logIds),
      [['a2', 'a3'], ['b1', 'b2']],
      `page size ${pageSize}`,
    )
  }
})
