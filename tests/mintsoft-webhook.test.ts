import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import test from 'node:test'
import { NextResponse } from 'next/server'
import {
  handleMintsoftBookedInWebhook,
  type MintsoftBookedInWebhookRouteDependencies,
} from '../app/api/webhooks/mintsoft/asn-booked-in/route.ts'
import {
  buildMintsoftWebhookRetryStateResetMetadata,
  createMintsoftWebhookEventRepository,
  shouldLogMintsoftWebhookRetryStateReset,
} from '../lib/jobs/wms/process-mintsoft-booked-in-event.ts'
import * as authModuleNs from '../lib/connectors/mintsoft/api/auth.ts'
import * as webhookValidationModuleNs from '../lib/connectors/mintsoft/webhook-validation.ts'
import * as webhookEventsModuleNs from '../lib/connectors/mintsoft/webhook-events.ts'
import type { MintsoftWebhookEventRepository } from '../lib/connectors/mintsoft/webhook-events.ts'
import type { PersistMintsoftWebhookEventInput } from '../lib/connectors/mintsoft/webhook-events.ts'

const authModule = 'default' in authModuleNs
  ? authModuleNs.default as typeof import('../lib/connectors/mintsoft/api/auth.ts')
  : authModuleNs
const webhookValidationModule = 'default' in webhookValidationModuleNs
  ? webhookValidationModuleNs.default as typeof import('../lib/connectors/mintsoft/webhook-validation.ts')
  : webhookValidationModuleNs
const webhookEventsModule = 'default' in webhookEventsModuleNs
  ? webhookEventsModuleNs.default as typeof import('../lib/connectors/mintsoft/webhook-events.ts')
  : webhookEventsModuleNs

const {
  verifyMintsoftWebhookSignature,
} = authModule
const {
  extractMintsoftWebhookTimestamp,
  extractMintsoftWebhookTimestampCandidate,
  extractMintsoftWebhookTimestampCandidateFromRequest,
  isMintsoftWebhookTimestampFresh,
} = webhookValidationModule
const { persistMintsoftWebhookEvent } = webhookEventsModule

const WEBHOOK_SECRET = 'top-secret'

type RepositoryFactoryOptions = NonNullable<Parameters<typeof createMintsoftWebhookEventRepository>[0]>

function buildInput(): PersistMintsoftWebhookEventInput {
  return {
    externalEventId: 'evt-123',
    externalAsnId: 'asn-123',
    payload: {
      id: 'evt-123',
      asnId: 'asn-123',
      bookedInQty: 5,
    },
  }
}

function buildSignedWebhookRequest(payload: Record<string, unknown>, timestamp = new Date().toISOString()): Request {
  const rawBody = JSON.stringify({ timestamp, ...payload })
  const signature = createHmac('sha256', WEBHOOK_SECRET).update(`${timestamp}.${rawBody}`, 'utf8').digest('hex')
  return new Request('https://ims.example.com/api/webhooks/mintsoft/asn-booked-in', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-mintsoft-signature': signature,
      'x-mintsoft-timestamp': timestamp,
    },
    body: rawBody,
  })
}

function buildWebhookRouteDependencies(
  repository: MintsoftWebhookEventRepository,
  logs: unknown[] = [],
  maintenance: (() => NextResponse | null) | null = null,
  refusals: Array<{ route: string; reason: 'maintenance_mode' }> = [],
): MintsoftBookedInWebhookRouteDependencies {
  return {
    recordMaintenanceRefusal(detail) {
      refusals.push(detail)
    },
    async getMaintenanceModeResponse() {
      return maintenance ? maintenance() : null
    },
    async getMintsoftApiConfiguration() {
      return {
        baseUrl: '',
        authMode: 'credentials' as const,
        staticApiKey: '',
        username: '',
        password: '',
        webhookSecret: WEBHOOK_SECRET,
        orderLookupConnector: null,
      }
    },
    async isIntegrationPluginEnabled(plugin) {
      return plugin === 'mintsoft'
    },
    isUniqueConstraintError() {
      return false
    },
    async logActivity(entry) {
      logs.push(entry)
    },
    repository,
  }
}

test('verifyMintsoftWebhookSignature accepts signed timestamp and body digests', () => {
  const secret = 'top-secret'
  const rawBody = JSON.stringify({ eventId: 'evt-1' })
  const timestamp = '2026-04-22T10:00:00.000Z'
  const signedPayload = `${timestamp}.${rawBody}`
  const hex = createHmac('sha256', secret).update(signedPayload, 'utf8').digest('hex')
  const base64 = createHmac('sha256', secret).update(signedPayload, 'utf8').digest('base64')

  assert.equal(verifyMintsoftWebhookSignature(rawBody, hex, secret, { timestamp }), true)
  assert.equal(verifyMintsoftWebhookSignature(rawBody, `sha256=${hex}`, secret, { timestamp }), true)
  assert.equal(verifyMintsoftWebhookSignature(rawBody, base64, secret, { timestamp }), true)
  assert.equal(verifyMintsoftWebhookSignature(rawBody, `${base64} `, secret, { timestamp }), true)
  assert.equal(verifyMintsoftWebhookSignature(rawBody, 'wrong', secret, { timestamp }), false)
})

test('verifyMintsoftWebhookSignature binds the timestamp into the signature', () => {
  const secret = 'top-secret'
  const rawBody = JSON.stringify({ eventId: 'evt-1' })
  const timestamp = '2026-04-22T10:00:00.000Z'
  const tamperedTimestamp = '2026-04-22T10:05:00.000Z'
  const signature = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`, 'utf8').digest('hex')

  assert.equal(verifyMintsoftWebhookSignature(rawBody, signature, secret, { timestamp }), true)
  assert.equal(verifyMintsoftWebhookSignature(rawBody, signature, secret, { timestamp: tamperedTimestamp }), false)
  assert.equal(verifyMintsoftWebhookSignature(rawBody, signature, secret), false)
})

test('verifyMintsoftWebhookSignature rejects body-only signatures', () => {
  const secret = 'top-secret'
  const rawBody = JSON.stringify({ eventId: 'evt-1' })
  const signature = createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')

  assert.equal(verifyMintsoftWebhookSignature(rawBody, signature, secret, {
    timestamp: '2026-04-22T10:00:00.000Z',
  }), false)
})

test('persistMintsoftWebhookEvent creates a new event when none exists', async () => {
  const created: Array<{ id: string; externalEventId: string }> = []
  const input = buildInput()

  const result = await persistMintsoftWebhookEvent(
    {
      async createEvent(eventInput: PersistMintsoftWebhookEventInput) {
        created.push({ id: 'created-1', externalEventId: eventInput.externalEventId })
        return { id: 'created-1' }
      },
      async findEvent() {
        return null
      },
      async updatePendingEvent() {
        return false
      },
    },
    input,
    {
      isUniqueConstraintError() {
        return false
      },
    },
  )

  assert.deepEqual(result, {
    status: 'created',
    eventId: 'created-1',
  })
  assert.equal(created.length, 1)
  assert.equal(created[0]?.externalEventId, input.externalEventId)
})

test('persistMintsoftWebhookEvent reports duplicates for already processed events', async () => {
  const input = buildInput()

  const result = await persistMintsoftWebhookEvent(
    {
      async createEvent() {
        throw new Error('should not create')
      },
      async findEvent() {
        return {
          id: 'existing-1',
          processedAt: new Date('2026-04-21T00:00:00.000Z'),
        }
      },
      async updatePendingEvent() {
        throw new Error('should not update')
      },
    },
    input,
    {
      isUniqueConstraintError() {
        return false
      },
    },
  )

  assert.deepEqual(result, {
    status: 'duplicate',
    eventId: 'existing-1',
  })
})

test('persistMintsoftWebhookEvent updates the pending row after a concurrent unique-key race', async () => {
  const input = buildInput()
  const updates: string[] = []
  let findCalls = 0

  const result = await persistMintsoftWebhookEvent(
    {
      async createEvent() {
        const error = new Error('duplicate')
        ;(error as Error & { code?: string }).code = 'P2002'
        throw error
      },
      async findEvent() {
        findCalls += 1
        if (findCalls === 1) return null
        return {
          id: 'concurrent-1',
          processedAt: null,
        }
      },
      async updatePendingEvent(id: string) {
        updates.push(id)
        return true
      },
    },
    input,
    {
      isUniqueConstraintError(error: unknown) {
        return (error as { code?: string } | null)?.code === 'P2002'
      },
    },
  )

  assert.deepEqual(result, {
    status: 'updated',
    eventId: 'concurrent-1',
  })
  assert.deepEqual(updates, ['concurrent-1'])
})

test('Mintsoft webhook retry reset helper preserves prior dead-letter state for audit logs', () => {
  const previous = {
    id: 'event-dead',
    processingStatus: 'DEAD',
    processingAttempts: 12,
    nextRetryAt: null,
    deadLetteredAt: new Date('2026-05-14T10:00:00.000Z'),
    lastError: 'ASN never finalized',
  }

  assert.equal(shouldLogMintsoftWebhookRetryStateReset(previous), true)
  assert.deepEqual(
    buildMintsoftWebhookRetryStateResetMetadata(previous),
    {
      eventId: 'event-dead',
      priorStatus: 'DEAD',
      priorAttempts: 12,
      priorNextRetryAt: null,
      priorDeadLetteredAt: '2026-05-14T10:00:00.000Z',
      priorLastError: 'ASN never finalized',
    },
  )
  assert.equal(
    shouldLogMintsoftWebhookRetryStateReset({
      id: 'event-new',
      processingStatus: 'PENDING',
      processingAttempts: 0,
      nextRetryAt: null,
      deadLetteredAt: null,
      lastError: null,
    }),
    false,
  )
})

test('Mintsoft webhook repository factory accepts injected storage and audits retry-state reset', async () => {
  const input = buildInput()
  const priorNextRetryAt = new Date('2026-05-14T09:00:00.000Z')
  const findArgs: unknown[] = []
  const updateArgs: unknown[] = []
  const activityLogs: unknown[] = []
  const client = {
    async create() {
      throw new Error('create should not run')
    },
    async findUnique(args: unknown) {
      findArgs.push(args)
      return {
        id: 'event-dead',
        processingStatus: 'DEAD',
        processingAttempts: 4,
        nextRetryAt: priorNextRetryAt,
        deadLetteredAt: null,
        lastError: 'previous failure',
      }
    },
    async updateMany(args: unknown) {
      updateArgs.push(args)
      return { count: 1 }
    },
  }
  const repository = createMintsoftWebhookEventRepository({
    client: client as unknown as RepositoryFactoryOptions['client'],
    async logActivity(entry) {
      activityLogs.push(entry)
    },
  })

  const updated = await repository.updatePendingEvent('event-dead', input)

  assert.equal(updated, true)
  assert.equal(findArgs.length, 1)
  assert.equal(updateArgs.length, 1)
  assert.deepEqual((updateArgs[0] as { where?: unknown }).where, {
    id: 'event-dead',
    processedAt: null,
    processingStatus: { not: 'DISCARDED' },
  })
  assert.equal(activityLogs.length, 1)
  const activityLog = activityLogs[0] as { action?: string; metadata?: Record<string, unknown> }
  assert.equal(activityLog.action, 'mintsoft_webhook_retry_state_reset')
  assert.deepEqual(activityLog.metadata, {
    eventId: 'event-dead',
    priorStatus: 'DEAD',
    priorAttempts: 4,
    priorNextRetryAt: '2026-05-14T09:00:00.000Z',
    priorDeadLetteredAt: null,
    priorLastError: 'previous failure',
    externalEventId: input.externalEventId,
    externalAsnId: input.externalAsnId,
  })
})

test('Mintsoft booked-in webhook route persists and returns 202 without processing inline', async () => {
  const logs: unknown[] = []
  const createdInputs: PersistMintsoftWebhookEventInput[] = []
  const repository: MintsoftWebhookEventRepository = {
    async createEvent(input) {
      createdInputs.push(input)
      return { id: 'event-1' }
    },
    async findEvent() {
      return null
    },
    async updatePendingEvent() {
      throw new Error('updatePendingEvent should not run for a new event')
    },
  }

  const response = await handleMintsoftBookedInWebhook(
    buildSignedWebhookRequest({ eventId: 'evt-route-1', externalAsnId: 'asn-route-1' }),
    buildWebhookRouteDependencies(repository, logs),
  )
  const body = await response.json() as {
    accepted?: boolean
    externalEventId?: string
    externalAsnId?: string | null
    queued?: boolean
    pending?: boolean
  }

  assert.equal(response.status, 202)
  assert.deepEqual(body, {
    accepted: true,
    externalEventId: 'evt-route-1',
    externalAsnId: 'asn-route-1',
    queued: true,
    pending: true,
  })
  assert.equal(createdInputs.length, 1)
  assert.equal(createdInputs[0]?.externalEventId, 'evt-route-1')
  assert.equal((logs[0] as { action?: string } | undefined)?.action, 'mintsoft_webhook_event_created')
})

test('Mintsoft booked-in webhook route returns duplicate marker for processed events', async () => {
  const logs: unknown[] = []
  const repository: MintsoftWebhookEventRepository = {
    async createEvent() {
      throw new Error('createEvent should not run for a duplicate event')
    },
    async findEvent() {
      return { id: 'event-processed', processedAt: new Date('2026-04-22T10:05:00.000Z') }
    },
    async updatePendingEvent() {
      throw new Error('updatePendingEvent should not run for a processed duplicate')
    },
  }

  const response = await handleMintsoftBookedInWebhook(
    buildSignedWebhookRequest({ eventId: 'evt-route-processed', externalAsnId: 'asn-route-processed' }),
    buildWebhookRouteDependencies(repository, logs),
  )
  const body = await response.json() as {
    accepted?: boolean
    duplicate?: boolean
    externalEventId?: string
    externalAsnId?: string | null
  }

  assert.equal(response.status, 200)
  assert.deepEqual(body, {
    accepted: true,
    duplicate: true,
    externalEventId: 'evt-route-processed',
    externalAsnId: 'asn-route-processed',
  })
  assert.equal((logs[0] as { action?: string } | undefined)?.action, 'mintsoft_webhook_duplicate_ignored')
})

test('Mintsoft booked-in webhook route updates pending events and still returns 202', async () => {
  const logs: unknown[] = []
  const updatedInputs: PersistMintsoftWebhookEventInput[] = []
  const repository: MintsoftWebhookEventRepository = {
    async createEvent() {
      throw new Error('createEvent should not run for an existing pending event')
    },
    async findEvent() {
      return { id: 'event-pending', processedAt: null }
    },
    async updatePendingEvent(_id, input) {
      updatedInputs.push(input)
      return true
    },
  }

  const response = await handleMintsoftBookedInWebhook(
    buildSignedWebhookRequest({ eventId: 'evt-route-pending', externalAsnId: 'asn-route-pending' }),
    buildWebhookRouteDependencies(repository, logs),
  )
  const body = await response.json() as {
    accepted?: boolean
    externalEventId?: string
    externalAsnId?: string | null
    queued?: boolean
    pending?: boolean
  }

  assert.equal(response.status, 202)
  assert.equal(body.accepted, true)
  assert.equal(body.queued, true)
  assert.equal(body.pending, true)
  assert.equal(updatedInputs.length, 1)
  assert.equal(updatedInputs[0]?.externalEventId, 'evt-route-pending')
  assert.equal((logs[0] as { action?: string } | undefined)?.action, 'mintsoft_webhook_event_updated')
})

test('Mintsoft booked-in webhook route requires a signed timestamp header', async () => {
  const timestamp = new Date().toISOString()
  const rawBody = JSON.stringify({ timestamp, eventId: 'evt-body-timestamp', externalAsnId: 'asn-body-timestamp' })
  const signature = createHmac('sha256', WEBHOOK_SECRET).update(`${timestamp}.${rawBody}`, 'utf8').digest('hex')
  const repository: MintsoftWebhookEventRepository = {
    async createEvent() {
      throw new Error('createEvent should not run without a timestamp header')
    },
    async findEvent() {
      throw new Error('findEvent should not run without a timestamp header')
    },
    async updatePendingEvent() {
      throw new Error('updatePendingEvent should not run without a timestamp header')
    },
  }

  const response = await handleMintsoftBookedInWebhook(
    new Request('https://ims.example.com/api/webhooks/mintsoft/asn-booked-in', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-mintsoft-signature': signature,
      },
      body: rawBody,
    }),
    buildWebhookRouteDependencies(repository),
  )
  const body = await response.json() as { error?: string }

  assert.equal(response.status, 401)
  assert.equal(body.error, 'Missing webhook timestamp')
})

test('extractMintsoftWebhookTimestamp prefers signed body timestamps when present', () => {
  assert.deepEqual(
    extractMintsoftWebhookTimestamp({
      id: 'evt-1',
      createdAt: '2026-04-22T10:00:00.000Z',
    })?.toISOString(),
    '2026-04-22T10:00:00.000Z',
  )

  assert.equal(
    extractMintsoftWebhookTimestamp({
      id: 'evt-1',
    }),
    null,
  )
})

test('extractMintsoftWebhookTimestampCandidate returns the exact timestamp value to sign', () => {
  assert.deepEqual(
    extractMintsoftWebhookTimestampCandidate({
      id: 'evt-1',
      timestamp: 1776852000,
    }),
    {
      date: new Date('2026-04-22T10:00:00.000Z'),
      value: '1776852000',
      source: 'payload',
      key: 'timestamp',
    },
  )

  assert.deepEqual(
    extractMintsoftWebhookTimestampCandidate(
      { id: 'evt-1' },
      { 'x-mintsoft-timestamp': '2026-04-22T10:00:00.000Z' },
    ),
    {
      date: new Date('2026-04-22T10:00:00.000Z'),
      value: '2026-04-22T10:00:00.000Z',
      source: 'header',
      key: 'x-mintsoft-timestamp',
    },
  )
})

test('extractMintsoftWebhookTimestampCandidateFromRequest requires timestamp headers', () => {
  assert.equal(
    extractMintsoftWebhookTimestampCandidateFromRequest(
      '{"eventId":"evt-1","timestamp":1776852000.0}',
    ),
    null,
  )
})

test('extractMintsoftWebhookTimestampCandidateFromRequest ignores payload timestamp collisions', () => {
  assert.deepEqual(
    extractMintsoftWebhookTimestampCandidateFromRequest(
      '{"note":"got it at \\"timestamp\\":\\"2026-01-01T00:00:00.000Z\\"","timestamp":"2026-04-22T09:00:00.000Z"}',
      { 'x-mintsoft-timestamp': '2026-04-22T10:00:00.000Z' },
    ),
    {
      date: new Date('2026-04-22T10:00:00.000Z'),
      value: '2026-04-22T10:00:00.000Z',
      source: 'header',
      key: 'x-mintsoft-timestamp',
    },
  )
})

test('numeric timestamp header signatures use the exact header value', () => {
  const secret = 'top-secret'
  const rawBody = '{"eventId":"evt-1","timestamp":1776852000.0}'
  const timestamp = extractMintsoftWebhookTimestampCandidateFromRequest(
    rawBody,
    { 'x-mintsoft-timestamp': '1776852000.0' },
  )?.value
  const canonicalSignature = createHmac('sha256', secret)
    .update(`1776852000.${rawBody}`, 'utf8')
    .digest('hex')
  const exactTokenSignature = createHmac('sha256', secret)
    .update(`1776852000.0.${rawBody}`, 'utf8')
    .digest('hex')

  assert.equal(timestamp, '1776852000.0')
  assert.equal(verifyMintsoftWebhookSignature(rawBody, canonicalSignature, secret, { timestamp }), false)
  assert.equal(verifyMintsoftWebhookSignature(rawBody, exactTokenSignature, secret, { timestamp }), true)
})

test('extractMintsoftWebhookTimestamp falls back to common signed timestamp headers', () => {
  assert.deepEqual(
    extractMintsoftWebhookTimestamp(
      { id: 'evt-1' },
      { 'x-mintsoft-timestamp': '2026-04-22T10:00:00.000Z' },
    )?.toISOString(),
    '2026-04-22T10:00:00.000Z',
  )
})

test('isMintsoftWebhookTimestampFresh rejects stale signed timestamps', () => {
  const now = new Date('2026-04-22T10:10:00.000Z')

  assert.equal(
    isMintsoftWebhookTimestampFresh(new Date('2026-04-22T10:05:00.000Z'), now),
    true,
  )

  assert.equal(
    isMintsoftWebhookTimestampFresh(new Date('2026-04-22T09:30:00.000Z'), now),
    false,
  )
})


// ---------------------------------------------------------------------------
// o3d-hl8l: THE MAINTENANCE-MODE FENCE.
//
// The restore endpoint leaves maintenance mode ON when a restore backend cannot be confirmed dead,
// and this route used to persist a receipt event straight through that window. It is now fenced —
// as the FIRST statement, before the body is read and before the signature is verified, so nothing
// on the persist path can run.
// ---------------------------------------------------------------------------

function maintenanceResponse(): NextResponse {
  return NextResponse.json(
    { skipped: true, reason: 'maintenance_mode', detail: 'Database restore in progress.' },
    { status: 503 },
  )
}

test('the booked-in webhook refuses with 503 maintenance_mode and persists NOTHING while maintenance mode is on', async () => {
  const created: PersistMintsoftWebhookEventInput[] = []
  const logs: unknown[] = []
  const repository: MintsoftWebhookEventRepository = {
    async findEvent() { return null },
    async createEvent(input) {
      created.push(input)
      return { id: 'evt-row' }
    },
    async updatePendingEvent() { return true },
  }

  const response = await handleMintsoftBookedInWebhook(
    buildSignedWebhookRequest({ eventId: 'evt-maint', asnId: 'asn-maint' }),
    buildWebhookRouteDependencies(repository, logs, maintenanceResponse),
  )

  // The SPECIFIC refusal, not merely "not a 202": a 503 is the standard retry signal, and the
  // reason names maintenance mode so an operator reading the sender's delivery log knows why.
  assert.equal(response.status, 503)
  assert.deepEqual(await response.json(), {
    skipped: true,
    reason: 'maintenance_mode',
    detail: 'Database restore in progress.',
  })

  // The whole point: no row, and no activity row either. Both are writes into a database that may
  // still be being replayed over.
  assert.deepEqual(created, [], 'no receipt event may be persisted during maintenance mode')
  assert.deepEqual(logs, [], 'and no activity row either')
})

test('the booked-in webhook fence runs BEFORE signature verification, so an unsigned delivery is refused as maintenance rather than unauthorized', async () => {
  const repository: MintsoftWebhookEventRepository = {
    async findEvent() { return null },
    async createEvent() { return { id: 'x' } },
    async updatePendingEvent() { return true },
  }
  const request = new Request('https://ims.example.com/api/webhooks/mintsoft/asn-booked-in', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ eventId: 'evt-unsigned' }),
  })

  const response = await handleMintsoftBookedInWebhook(
    request,
    buildWebhookRouteDependencies(repository, [], maintenanceResponse),
  )

  // 503 (fenced), NOT 401 (rejected signature) — the ordering is the assertion. If the fence moved
  // below the signature check, this delivery would be a 401 and the fence would be reading the
  // webhook secret out of the database mid-restore to decide it.
  assert.equal(response.status, 503)
  assert.equal((await response.json()).reason, 'maintenance_mode')
})

test('with maintenance mode OFF the booked-in webhook still persists and returns 202', async () => {
  const created: PersistMintsoftWebhookEventInput[] = []
  const repository: MintsoftWebhookEventRepository = {
    async findEvent() { return null },
    async createEvent(input) {
      created.push(input)
      return { id: 'evt-row' }
    },
    async updatePendingEvent() { return true },
  }

  const response = await handleMintsoftBookedInWebhook(
    buildSignedWebhookRequest({ eventId: 'evt-open', asnId: 'asn-open' }),
    buildWebhookRouteDependencies(repository, []),
  )

  assert.equal(response.status, 202)
  assert.deepEqual(created.map((input) => input.externalEventId), ['evt-open'])
})

// ---------------------------------------------------------------------------
// o3d-hl8l r3 (Codex r2 finding 1): A REFUSED CALLBACK LEFT NO TRACE AT ALL.
//
// Round 2 built the Re-check recovery and kept the 503, but the refusal itself was silent: no row
// (deliberately — the fence exists to stop writes), and no log line either. The earliest anything
// noticed was the WMS watchdog's overdue-ASN alert, a day after the ETA at best and seven days for
// an ASN with none, and only if a WMS connector is enabled and an active admin exists to notify.
// ---------------------------------------------------------------------------

test('o3d-hl8l r3: a refused booked-in callback is recorded at the fence, and still writes nothing to the database', async () => {
  const created: PersistMintsoftWebhookEventInput[] = []
  const logs: unknown[] = []
  const refusals: Array<{ route: string; reason: 'maintenance_mode' }> = []
  const repository: MintsoftWebhookEventRepository = {
    async findEvent() { return null },
    async createEvent(input) {
      created.push(input)
      return { id: 'evt-row' }
    },
    async updatePendingEvent() { return true },
  }

  const response = await handleMintsoftBookedInWebhook(
    buildSignedWebhookRequest({ eventId: 'evt-maint-logged', asnId: 'asn-maint-logged' }),
    buildWebhookRouteDependencies(repository, logs, maintenanceResponse, refusals),
  )

  assert.equal(response.status, 503)
  // Recorded once, naming the route, with the SPECIFIC reason — not a generic "something failed".
  assert.deepEqual(refusals, [{
    route: 'app/api/webhooks/mintsoft/asn-booked-in',
    reason: 'maintenance_mode',
  }])
  // And the fence's own guarantee is intact: the record is not a database write.
  assert.deepEqual(created, [], 'the refusal record must not become a receipt-event row')
  assert.deepEqual(logs, [], 'nor an activity row — logActivity writes into the window being replayed over')
})

test('o3d-hl8l r3: nothing is recorded when the fence does not fire', async () => {
  const refusals: Array<{ route: string; reason: 'maintenance_mode' }> = []
  const repository: MintsoftWebhookEventRepository = {
    async findEvent() { return null },
    async createEvent() { return { id: 'evt-row' } },
    async updatePendingEvent() { return true },
  }

  const response = await handleMintsoftBookedInWebhook(
    buildSignedWebhookRequest({ eventId: 'evt-open-2', asnId: 'asn-open-2' }),
    buildWebhookRouteDependencies(repository, [], null, refusals),
  )

  assert.equal(response.status, 202)
  assert.deepEqual(refusals, [], 'a delivered callback is not a refused one')
})

test('o3d-hl8l r3: the fenced webhook 503 carries Retry-After, so "the sender retries" is a schedule and not a hope', async () => {
  const { buildMaintenanceModeResponse, MAINTENANCE_MODE_RETRY_AFTER_SECONDS } = await import('../lib/maintenance-mode.ts')

  const webhook = buildMaintenanceModeResponse('webhook', { reason: 'Database restore in progress.' })
  assert.equal(webhook.status, 503)
  assert.equal(webhook.headers.get('Retry-After'), String(MAINTENANCE_MODE_RETRY_AFTER_SECONDS))

  // The cron side is a 423 an operator reads, not a sender: no schedule is being promised there.
  const cron = buildMaintenanceModeResponse('cron', { reason: null })
  assert.equal(cron.status, 423)
  assert.equal(cron.headers.get('Retry-After'), null)
})

test('Mintsoft booked-in webhook route stores an allowlisted projection, never customer fields', async () => {
  const logs: unknown[] = []
  const createdInputs: PersistMintsoftWebhookEventInput[] = []
  const repository: MintsoftWebhookEventRepository = {
    async createEvent(input) {
      createdInputs.push(input)
      return { id: 'event-pii' }
    },
    async findEvent() {
      return null
    },
    async updatePendingEvent() {
      throw new Error('updatePendingEvent should not run for a new event')
    },
  }

  const response = await handleMintsoftBookedInWebhook(
    buildSignedWebhookRequest({
      eventId: 'evt-pii',
      asnId: 'asn-pii',
      ASNId: 4242,
      WarehouseId: 7,
      Status: 'Booked In',
      CustomerName: 'Jane Doe',
      Email: 'jane@example.com',
      Address: { Line1: '1 High St' },
      Items: [
        { SKU: 'SKU-1', QuantityBooked: 3, ProductId: 99, CustomerName: 'Jane Doe', Email: 'jane@example.com', Address1: '1 High St' },
      ],
    }),
    buildWebhookRouteDependencies(repository, logs),
  )

  assert.equal(response.status, 202)
  assert.equal(createdInputs.length, 1)
  const stored = createdInputs[0]!.payload as Record<string, unknown>
  assert.equal(createdInputs[0]!.externalEventId, 'evt-pii')
  assert.equal(createdInputs[0]!.externalAsnId, 'asn-pii')
  assert.equal(stored.ASNId, 4242)
  assert.equal(stored.WarehouseId, 7)
  assert.equal(stored.Status, 'Booked In')
  assert.deepEqual(stored.Items, [{ SKU: 'SKU-1', QuantityBooked: 3, ProductId: 99 }])
  const serialised = JSON.stringify(stored)
  for (const leaked of ['Jane', 'jane@example.com', 'High St', 'CustomerName', 'Address']) {
    assert.ok(!serialised.includes(leaked), `stored payload must not contain ${leaked}`)
  }
})

test('Mintsoft booked-in webhook route derives event identity from the raw body, not the projection', async () => {
  const createdInputs: PersistMintsoftWebhookEventInput[] = []
  const repository: MintsoftWebhookEventRepository = {
    async createEvent(input) {
      createdInputs.push(input)
      return { id: 'event-id' }
    },
    async findEvent() {
      return null
    },
    async updatePendingEvent() {
      throw new Error('unexpected')
    },
  }
  // No allowlisted identity key at all: the event id falls back to the hash of the RAW body (which
  // includes the dropped key), so identity cannot depend on what the projection kept.
  const timestamp = new Date().toISOString()
  const rawBody = JSON.stringify({ timestamp, customKey: 'dropped' })
  const response = await handleMintsoftBookedInWebhook(
    buildSignedWebhookRequest({ customKey: 'dropped' }, timestamp),
    buildWebhookRouteDependencies(repository, []),
  )
  assert.equal(response.status, 202)
  assert.equal(createdInputs[0]!.externalEventId, createHash('sha256').update(rawBody).digest('hex'))
  assert.equal(createdInputs[0]!.externalAsnId, null)
  assert.equal('customKey' in (createdInputs[0]!.payload as object), false)
})
