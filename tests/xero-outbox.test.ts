import assert from 'node:assert/strict'
import test from 'node:test'

import { INTEGRATION_OUTBOX_STATUS, type IntegrationOutboxRow } from '@/lib/domain/integrations/outbox'
import {
  buildXeroAccountingOutboxIdempotencyKey,
  parseXeroAccountingOutboxPayload,
  scheduleXeroAccountingOutbox,
  XERO_ACCOUNTING_POST_OPERATION,
  XERO_OUTBOX_CONNECTOR,
  type XeroOutboxScheduleClient,
} from '@/lib/connectors/xero/outbox'
import { adapterUniqueViolation } from '@/tests/helpers/prisma-unique-error'

// o3d-5od: the REAL @prisma/adapter-pg shape (no meta.target, quoted column), not a
// hand-built meta.target that production never produces.
function uniqueError() {
  return adapterUniqueViolation(['idempotencyKey'], {
    modelName: 'IntegrationOutbox',
    constraintName: 'integration_outbox_idempotencyKey_key',
  })
}

function makeRow(overrides: Partial<IntegrationOutboxRow> = {}): IntegrationOutboxRow {
  const now = new Date('2026-04-28T10:00:00.000Z')
  return {
    id: 'outbox-1',
    connector: XERO_OUTBOX_CONNECTOR,
    operation: XERO_ACCOUNTING_POST_OPERATION,
    idempotencyKey: buildXeroAccountingOutboxIdempotencyKey('sync-1'),
    payloadJson: { accountingSyncLogId: 'sync-1' },
    status: INTEGRATION_OUTBOX_STATUS.PENDING,
    attempts: 0,
    nextAttemptAt: null,
    lastError: null,
    lockedAt: null,
    lockedBy: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

function makeClient(initialRows: IntegrationOutboxRow[] = [], syncRows: Record<string, { createdAt: Date; type: string }> = {}) {
  const rows = [...initialRows]
  const syncReads: string[] = []
  const client: XeroOutboxScheduleClient = {
    accountingSyncLog: {
      async findUnique(args) {
        syncReads.push(args.where.id)
        return syncRows[args.where.id] ?? null
      },
    },
    integrationOutbox: {
      async create(args: unknown) {
        const data = (args as { data: Partial<IntegrationOutboxRow> }).data
        if (rows.some((row) => row.idempotencyKey === data.idempotencyKey)) throw uniqueError()
        const row = makeRow({
          ...data,
          id: `outbox-${rows.length + 1}`,
          attempts: data.attempts ?? 0,
          nextAttemptAt: data.nextAttemptAt ?? null,
          lastError: data.lastError ?? null,
          lockedAt: data.lockedAt ?? null,
          lockedBy: data.lockedBy ?? null,
        })
        rows.push(row)
        return row
      },
      async findUnique(args: unknown) {
        const where = (args as { where: { id?: string; idempotencyKey?: string } }).where
        if (where.id) return rows.find((row) => row.id === where.id) ?? null
        if (where.idempotencyKey) return rows.find((row) => row.idempotencyKey === where.idempotencyKey) ?? null
        return null
      },
      async findMany() {
        return rows
      },
      async updateMany(args: unknown) {
        const { where, data } = args as { where: { id?: string }; data: Partial<IntegrationOutboxRow> }
        const matched = rows.filter((row) => !where.id || row.id === where.id)
        for (const row of matched) Object.assign(row, data, { updatedAt: new Date('2026-04-28T10:01:00.000Z') })
        return { count: matched.length }
      },
    },
  }
  return { client, rows, syncReads }
}

test('Xero accounting outbox uses deterministic sync-log keys and validates payloads', () => {
  assert.equal(
    buildXeroAccountingOutboxIdempotencyKey('Sync Log 1'),
    'xero:accounting.post:sync-log-1',
  )
  assert.deepEqual(
    parseXeroAccountingOutboxPayload({ id: 'outbox-1', payloadJson: { accountingSyncLogId: 'sync-1' } }),
    { accountingSyncLogId: 'sync-1' },
  )
  assert.throws(
    () => parseXeroAccountingOutboxPayload({ id: 'outbox-2', payloadJson: { accountingSyncLogId: '' } }),
    /outbox-2 is invalid: accountingSyncLogId/,
  )
})

test('Xero accounting outbox scheduling reopens failed rows without creating duplicates', async () => {
  const { client, rows } = makeClient()

  await scheduleXeroAccountingOutbox(client, { accountingSyncLogId: 'sync-1' })
  rows[0].status = INTEGRATION_OUTBOX_STATUS.PERMANENT_FAILED
  rows[0].attempts = 5
  rows[0].lastError = 'previous failure'

  const nextAttemptAt = new Date('2026-04-28T10:05:00.000Z')
  const row = await scheduleXeroAccountingOutbox(client, {
    accountingSyncLogId: 'sync-1',
    nextAttemptAt,
  })

  assert.equal(rows.length, 1)
  assert.equal(row!.status, INTEGRATION_OUTBOX_STATUS.PENDING)
  assert.equal(row!.attempts, 0)
  assert.equal(row!.lastError, null)
  assert.deepEqual(row!.nextAttemptAt, nextAttemptAt)
})

test('Xero accounting outbox scheduling applies retry state to processing rows', async () => {
  const lockedAt = new Date('2026-04-28T10:02:00.000Z')
  const { client, rows } = makeClient([
    makeRow({
      status: INTEGRATION_OUTBOX_STATUS.PROCESSING,
      attempts: 1,
      lastError: 'stale failure',
      lockedAt,
      lockedBy: 'worker-1',
    }),
  ])

  const row = await scheduleXeroAccountingOutbox(client, {
    accountingSyncLogId: 'sync-1',
    attempts: 4,
    resetAttempts: true,
  })

  assert.equal(rows.length, 1)
  assert.equal(row!.status, INTEGRATION_OUTBOX_STATUS.PROCESSING)
  assert.equal(row!.attempts, 4)
  assert.equal(row!.lastError, null)
  assert.deepEqual(row!.lockedAt, lockedAt)
})

// THE WRITER-SIDE CUT-OFF AT THE RE-ARM: a sync row queued before the live-from instant is never given a job, and a settled job of it is never re-armed.
const LIVE_FROM = '2026-06-01T00:00:00Z'
const cutoffContext = {
  env: { PRODUCER_HOLD_ENFORCED_DESTINATIONS: 'xero', XERO_WRITE_ALLOWED_TENANT: 'tenant-1', XERO_WRITES_LIVE_FROM: LIVE_FROM },
  now: new Date('2026-06-10T00:00:00Z'),
}
const BEFORE = new Date('2026-05-31T23:00:00Z')
const AFTER = new Date('2026-06-02T00:00:00Z')

test('Xero accounting outbox scheduling creates no job for a row queued before the cut-off', async () => {
  const { client, rows } = makeClient([], { 'sync-1': { createdAt: BEFORE, type: 'COGS_JOURNAL' } })
  const row = await scheduleXeroAccountingOutbox(client, { accountingSyncLogId: 'sync-1', cutoffContext })
  assert.equal(row, null)
  assert.equal(rows.length, 0)
})

test('Xero accounting outbox scheduling does not re-arm a settled job of a row queued before the cut-off', async () => {
  for (const status of [INTEGRATION_OUTBOX_STATUS.SUCCEEDED, INTEGRATION_OUTBOX_STATUS.PERMANENT_FAILED]) {
    const { client, rows } = makeClient([makeRow({ status, attempts: 5, lastError: 'old' })], { 'sync-1': { createdAt: BEFORE, type: 'COGS_JOURNAL' } })
    const row = await scheduleXeroAccountingOutbox(client, { accountingSyncLogId: 'sync-1', cutoffContext, resetAttempts: true, attempts: 0 })
    assert.equal(row?.status, status)
    assert.equal(rows[0].status, status)
    assert.equal(rows[0].attempts, 5)
    assert.equal(rows[0].lastError, 'old')
  }
})

test('Xero accounting outbox scheduling still re-arms rows created at or after the cut-off, retired writers, and every row when no floor is in force', async () => {
  const settled = () => makeRow({ status: INTEGRATION_OUTBOX_STATUS.PERMANENT_FAILED, attempts: 5 })
  const after = makeClient([settled()], { 'sync-1': { createdAt: AFTER, type: 'COGS_JOURNAL' } })
  assert.equal((await scheduleXeroAccountingOutbox(after.client, { accountingSyncLogId: 'sync-1', cutoffContext }))?.status, INTEGRATION_OUTBOX_STATUS.PENDING)
  // A retired writer's row is exempt from the cut-off: it must reach the processor that retires it, however old.
  const retired = makeClient([settled()], { 'sync-1': { createdAt: BEFORE, type: 'TAX_RATE_SYNC' } })
  assert.equal((await scheduleXeroAccountingOutbox(retired.client, { accountingSyncLogId: 'sync-1', cutoffContext }))?.status, INTEGRATION_OUTBOX_STATUS.PENDING)
  // No floor in force: legacy behaviour, and the sync row is not even read.
  const none = makeClient([settled()], { 'sync-1': { createdAt: BEFORE, type: 'COGS_JOURNAL' } })
  assert.equal((await scheduleXeroAccountingOutbox(none.client, { accountingSyncLogId: 'sync-1', cutoffContext: { env: {}, now: cutoffContext.now } }))?.status, INTEGRATION_OUTBOX_STATUS.PENDING)
  assert.deepEqual(none.syncReads, [])
})
