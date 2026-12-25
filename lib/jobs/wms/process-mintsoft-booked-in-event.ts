import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { Prisma } from '@/app/generated/prisma/client'
import { MintsoftConnector, fetchMintsoftAsns } from '@/lib/connectors/mintsoft'
import { fetchMintsoftAsnByIdState } from '@/lib/connectors/mintsoft/api/client'
import type {
  MintsoftWebhookEventRepository,
  PersistMintsoftWebhookEventInput,
} from '@/lib/connectors/mintsoft/webhook-events'
import type { WmsAsnRef, WmsConnector } from '@/lib/connectors/wms/types'
import {
  buildMintsoftWebhookReplayForAsnWhere,
  buildMintsoftWebhookSweepWhere,
  WMS_INBOUND_EVENT_PROCESSING_STATUS,
  processBookedInEvent,
  type ProcessMintsoftBookedInResult,
} from '@/lib/connectors/mintsoft/sync/booked-in-service'

const DEFAULT_WEBHOOK_SWEEPER_PAGE_SIZE = 250
const MINTSOFT_USE_BULK_ASN_LOOKUP_ENV = 'MINTSOFT_USE_BULK_ASN_LOOKUP'
const MINTSOFT_WEBHOOK_SWEEPER_PAGE_SIZE_ENV = 'MINTSOFT_WEBHOOK_SWEEPER_PAGE_SIZE'

let mintsoftConnector: MintsoftConnector | null = null

type FetchMintsoftBookedInAsnOptions = {
  connector?: Pick<WmsConnector, 'fetchAsnById'>
  env?: Record<string, string | undefined>
  fetchAsns?: () => Promise<WmsAsnRef[]>
}

type ProcessMintsoftBookedInEventJobOptions = {
  fetchRemoteAsn?: (externalAsnId: string) => Promise<WmsAsnRef | null>
  approveReview?: boolean
  /** `reviewDetails.generatedAt` of the review being approved (see ProcessMintsoftBookedInEventOptions). */
  reviewedGeneratedAt?: string
}

type SweepUnprocessedMintsoftBookedInEventsOptions = ProcessMintsoftBookedInEventJobOptions & {
  env?: Record<string, string | undefined>
  pageSize?: number
}

type MintsoftWebhookEventDelegate = Pick<typeof db.wmsInboundReceiptEvent, 'create' | 'findUnique' | 'updateMany'>

/** Longest an event insert waits for the ASN header before inserting without it. */
const INGESTION_LOCK_WAIT_MS = 10_000

type CreateMintsoftWebhookEventRepositoryOptions = {
  /** Test seam: shortens the header lock wait. */
  lockWaitMs?: number
  client?: MintsoftWebhookEventDelegate
  logActivity?: typeof logActivity
}

type MintsoftWebhookRetryResetSnapshot = {
  id: string
  processingStatus: string
  processingAttempts: number
  nextRetryAt: Date | null
  deadLetteredAt: Date | null
  lastError: string | null
}

type MintsoftBookedInCounters = {
  processed: number
  duplicates: number
  pending: number
  requiresReview: number
  failed: number
  /** PRESENT ONLY WHEN NON-ZERO: processed events whose storefront stock enqueue failed (the store keeps advertising the pre-receipt quantity). */
  stockEnqueueFailures?: number
  /** PRESENT ONLY WHEN NON-ZERO: those the outbound-write hold refused. */
  stockEnqueueHeld?: number
}

export type ProcessMintsoftBookedInEventsResult = MintsoftBookedInCounters & {
  attempted: number
}

function getMintsoftConnector(): MintsoftConnector {
  mintsoftConnector ??= new MintsoftConnector()
  return mintsoftConnector
}

function getConnectorName(connector: Pick<WmsConnector, 'fetchAsnById'>): string {
  return (connector as { constructor?: { name?: string } }).constructor?.name?.trim() || 'unknown connector'
}

export function shouldLogMintsoftWebhookRetryStateReset(
  previous: MintsoftWebhookRetryResetSnapshot,
): boolean {
  return previous.processingStatus !== WMS_INBOUND_EVENT_PROCESSING_STATUS.pending
    || previous.processingAttempts > 0
    || previous.nextRetryAt != null
    || previous.deadLetteredAt != null
    || previous.lastError != null
}

export function buildMintsoftWebhookRetryStateResetMetadata(
  previous: MintsoftWebhookRetryResetSnapshot,
): Record<string, unknown> {
  return {
    eventId: previous.id,
    priorStatus: previous.processingStatus,
    priorAttempts: previous.processingAttempts,
    priorNextRetryAt: previous.nextRetryAt?.toISOString() ?? null,
    priorDeadLetteredAt: previous.deadLetteredAt?.toISOString() ?? null,
    priorLastError: previous.lastError,
  }
}

export function createMintsoftWebhookEventRepository(
  options: CreateMintsoftWebhookEventRepositoryOptions = {},
): MintsoftWebhookEventRepository {
  const client = options.client ?? db.wmsInboundReceiptEvent
  const activityLogger = options.logActivity ?? logActivity

  return {
    async createEvent(input) {
      const data = {
        connector: 'mintsoft',
        externalEventId: input.externalEventId,
        externalAsnId: input.externalAsnId,
        payload: input.payload,
        processingStatus: WMS_INBOUND_EVENT_PROCESSING_STATUS.pending,
        processingAttempts: 0,
        nextRetryAt: null,
        deadLetteredAt: null,
        lastError: null,
      }
      // An injected client is a test seam over the delegate alone. The real path inserts under the ASN header's FOR SHARE lock, the
      // ingestion half of the close-short fence (lib/domain/wms/asn-close-short.ts): closing an ASN short takes that header FOR UPDATE,
      // so an insert either commits first (the close then counts the event and refuses) or waits and lands on the closed ASN, where the
      // booked-in processor parks it for review. The header is taken alone, before the new row exists, so it adds no lock-order edge.
      if (options.client) return client.create({ data, select: { id: true } })
      // THE EVENT MUST NEVER BE LOST to the fence: a sender may not retry, and a dropped callback leaves the booked units out of IMS until
      // someone rechecks. The lock holders run up to 20 s (booked-in and close-short transactions), so the wait is bounded by `lock_timeout`
      // and the transaction is given room for it; if the locked insert still fails for any reason but a duplicate, the event is inserted
      // plainly, exactly as before the fence. A plain insert landing on an ASN closed short is parked for review by the booked-in processor.
      const lockWaitMs = options.lockWaitMs ?? INGESTION_LOCK_WAIT_MS
      try {
        return await db.$transaction(async (tx) => {
          if (input.externalAsnId) {
            await tx.$queryRaw`SELECT set_config('lock_timeout', ${`${lockWaitMs}ms`}, true)`
            await tx.$queryRaw`SELECT id FROM wms_asn_maps WHERE connector = ${data.connector} AND "externalAsnId" = ${input.externalAsnId} FOR SHARE`
          }
          return tx.wmsInboundReceiptEvent.create({ data, select: { id: true } })
        }, { maxWait: 5000, timeout: lockWaitMs + 10_000 })
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code === 'P2002') throw error
        console.warn(`[mintsoft-webhook] ASN header lock not taken for event ${input.externalEventId} (ASN ${input.externalAsnId ?? 'none'}); inserting without it: ${error instanceof Error ? error.message : String(error)}`)
        return db.wmsInboundReceiptEvent.create({ data, select: { id: true } })
      }
    },
    async findEvent(eventExternalId) {
      return client.findUnique({
        where: {
          connector_externalEventId: {
            connector: 'mintsoft',
            externalEventId: eventExternalId,
          },
        },
        select: { id: true, processedAt: true, processingStatus: true },
      })
    },
    async updatePendingEvent(id, input: PersistMintsoftWebhookEventInput) {
      const previous = await client.findUnique({
        where: { id },
        select: {
          id: true,
          processingStatus: true,
          processingAttempts: true,
          nextRetryAt: true,
          deadLetteredAt: true,
          lastError: true,
        },
      })
      const updated = await client.updateMany({
        where: {
          id,
          processedAt: null,
          // Closed by an operator: a redelivery must not reopen it (the race with the discard action).
          processingStatus: { not: WMS_INBOUND_EVENT_PROCESSING_STATUS.discarded },
        },
        data: {
          externalAsnId: input.externalAsnId,
          payload: input.payload,
          processingStatus: WMS_INBOUND_EVENT_PROCESSING_STATUS.pending,
          processingAttempts: 0,
          nextRetryAt: null,
          deadLetteredAt: null,
          lastError: null,
          // Clear row-level review state so the next attempt derives a fresh dry-run.
          // Historical approvals remain in ActivityLog.
          reviewDetails: Prisma.DbNull,
          reviewedAt: null,
          reviewedBy: null,
        },
      })
      if (updated.count > 0 && previous && shouldLogMintsoftWebhookRetryStateReset(previous)) {
        await activityLogger({
          entityType: 'SYNC',
          entityId: id,
          tag: 'sync',
          action: 'mintsoft_webhook_retry_state_reset',
          level: 'WARNING',
          description: `Reset Mintsoft webhook retry state for replayed event ${input.externalEventId}`,
          metadata: {
            ...buildMintsoftWebhookRetryStateResetMetadata(previous),
            externalEventId: input.externalEventId,
            externalAsnId: input.externalAsnId,
          },
          resolveUser: false,
        })
      }
      return updated.count > 0
    },
  }
}

export function isMintsoftBulkAsnLookupEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env[MINTSOFT_USE_BULK_ASN_LOOKUP_ENV]?.trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on'
}

export function getMintsoftWebhookSweeperPageSize(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env[MINTSOFT_WEBHOOK_SWEEPER_PAGE_SIZE_ENV]?.trim()
  if (!raw) return DEFAULT_WEBHOOK_SWEEPER_PAGE_SIZE

  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_WEBHOOK_SWEEPER_PAGE_SIZE
}

export async function fetchMintsoftBookedInAsn(
  externalAsnId: string,
  options?: FetchMintsoftBookedInAsnOptions,
): Promise<WmsAsnRef | null> {
  const normalizedExternalAsnId = externalAsnId.trim()
  if (!normalizedExternalAsnId) {
    throw new Error('externalAsnId is required')
  }

  if (isMintsoftBulkAsnLookupEnabled(options?.env)) {
    const asns = await (options?.fetchAsns ?? fetchMintsoftAsns)()
    return asns.find((asn) => asn.externalAsnId === normalizedExternalAsnId) ?? null
  }

  const connector = options?.connector ?? getMintsoftConnector()
  if (!connector.fetchAsnById) {
    throw new Error(
      `Configured WMS connector ${getConnectorName(connector)} does not support direct ASN lookup; `
      + `set ${MINTSOFT_USE_BULK_ASN_LOOKUP_ENV}=true to use the rollback bulk ASN lookup path.`,
    )
  }

  return connector.fetchAsnById(normalizedExternalAsnId)
}

/**
 * The warehouse's view of one ASN for the close-short fence, read-only, with "gone" kept apart from "could not be read".
 * `absent` is only an HTTP 404 on the by-id read; the rollback bulk list cannot prove absence, so a miss there is `unreadable`.
 * A transport, auth or 5xx failure throws (the caller treats it as unreachable).
 */
export async function fetchMintsoftAsnStateForClose(
  externalAsnId: string,
  options?: FetchMintsoftBookedInAsnOptions & { fetchState?: (id: string) => ReturnType<typeof fetchMintsoftAsnByIdState> },
): Promise<{ kind: 'read'; asn: WmsAsnRef; itemsDropped: boolean } | { kind: 'absent' } | { kind: 'unreadable' }> {
  const id = externalAsnId.trim()
  if (!id) throw new Error('externalAsnId is required')
  if (isMintsoftBulkAsnLookupEnabled(options?.env)) {
    const asns = await (options?.fetchAsns ?? fetchMintsoftAsns)()
    const asn = asns.find((candidate) => candidate.externalAsnId === id)
    return asn ? { kind: 'read', asn, itemsDropped: false } : { kind: 'unreadable' }
  }
  const state = await (options?.fetchState ?? fetchMintsoftAsnByIdState)(id)
  return state.kind === 'found' ? { kind: 'read', asn: state.asn, itemsDropped: state.itemsDropped } : state
}

export async function processMintsoftBookedInEvent(
  eventId: string,
  options?: ProcessMintsoftBookedInEventJobOptions,
): Promise<ProcessMintsoftBookedInResult> {
  return processBookedInEvent(eventId, {
    fetchRemoteAsn: options?.fetchRemoteAsn ?? fetchMintsoftBookedInAsn,
    approveReview: options?.approveReview,
    reviewedGeneratedAt: options?.reviewedGeneratedAt,
  })
}

function incrementCounter(counters: MintsoftBookedInCounters, result: ProcessMintsoftBookedInResult): void {
  if (result.status === 'processed') {
    counters.processed += 1
    if (result.stockEnqueue === 'failed') counters.stockEnqueueFailures = (counters.stockEnqueueFailures ?? 0) + 1
    else if (result.stockEnqueue === 'held') counters.stockEnqueueHeld = (counters.stockEnqueueHeld ?? 0) + 1
  } else if (result.status === 'duplicate') {
    counters.duplicates += 1
  } else if (result.status === 'pending') {
    counters.pending += 1
  } else if (result.status === 'requires_review') {
    counters.requiresReview += 1
  } else {
    counters.failed += 1
  }
}

/**
 * o3d-hl8l — THE RECOVERY FOR A BOOKED-IN CALLBACK THAT NEVER BECAME A ROW.
 *
 * The webhook route refuses (503) while maintenance mode is on rather than persisting into a window
 * a restore may still be replaying over. That is the right refusal — the fence runs BEFORE signature
 * verification, so persisting there would mean writing rows from unauthenticated callers — but it
 * only holds up if a dropped trigger can be recovered, and until now it could not be.
 *
 * `replayMintsoftBookedInEventsForAsn` is NOT that path: it re-drives rows that already exist. A
 * refused callback left no row, so there was nothing for it to find. The watchdog's overdue-ASN
 * alert DETECTS the loss (a day after the ETA, or a week without one) and then named no remedy.
 *
 * WHY A SYNTHETIC EVENT IS SOUND, and not an invented fact. The callback carries an ASN id and
 * nothing else that is used: `processBookedInEvent` re-fetches the ASN from the WMS and applies only
 * the DELTA over each line's `lastProcessedReceivedQty`. So this reconstructs the TRIGGER, never the
 * quantities — the warehouse remains the authority for those. It is also why a real callback
 * arriving later is harmless: it finds the delta already applied and books nothing in twice.
 *
 * EXISTING WORK FIRST. If unprocessed rows for this ASN already exist — dead-lettered, mid-ladder,
 * awaiting review — those are re-driven instead. Creating a second row alongside them would race
 * the sweeper for the same delta and turn a reviewable failure into two.
 */
export async function enqueueMintsoftBookedInRecheckForAsn(
  externalAsnId: string,
  options: { reason?: string; now?: () => Date; respectRetryDelay?: boolean } = {},
): Promise<MintsoftBookedInCounters & { created: boolean; deferred?: number }> {
  const normalized = externalAsnId.trim()
  if (!normalized) throw new Error('externalAsnId is required')

  const outstanding = await db.wmsInboundReceiptEvent.findFirst({
    where: buildMintsoftWebhookReplayForAsnWhere(normalized),
    select: { id: true },
  })
  if (outstanding) {
    // The AUTOMATIC pass must not retry an event before its schedule says so: replaying ignores `nextRetryAt`,
    // so a recheck every tick would burn the retry budget (and write a warning) far faster than the ladder intends.
    // An operator's explicit Re-check leaves this off and goes now.
    const replay = await replayMintsoftBookedInEventsForAsn(
      normalized,
      options.respectRetryDelay ? { onlyDue: true, now: (options.now ?? (() => new Date()))() } : {},
    )
    return { ...replay, created: false }
  }

  const at = (options.now ?? (() => new Date()))()
  const repository = createMintsoftWebhookEventRepository()
  // The id records WHERE this came from. It is deliberately not shaped like a Mintsoft event id: a
  // reader of this table must be able to tell a reconstructed trigger from a delivered callback, and
  // the (connector, externalEventId) unique key makes two rechecks in the same millisecond one row.
  const created = await repository.createEvent({
    externalEventId: `mintsoft-recheck:${normalized}:${at.toISOString()}`,
    externalAsnId: normalized,
    payload: {
      source: 'operator-recheck',
      externalAsnId: normalized,
      requestedAt: at.toISOString(),
      ...(options.reason ? { reason: options.reason } : {}),
    },
  })

  const counters = {
    processed: 0,
    duplicates: 0,
    pending: 0,
    requiresReview: 0,
    failed: 0,
  }
  incrementCounter(counters, await processMintsoftBookedInEvent(created.id))
  return { ...counters, created: true }
}

export async function replayMintsoftBookedInEventsForAsn(
  externalAsnId: string,
  options: { onlyDue?: boolean; now?: Date } = {},
): Promise<MintsoftBookedInCounters & { deferred?: number }> {
  const events = await db.wmsInboundReceiptEvent.findMany({
    where: buildMintsoftWebhookReplayForAsnWhere(externalAsnId),
    orderBy: { receivedAt: 'asc' },
    select: { id: true, nextRetryAt: true },
  })

  const counters: MintsoftBookedInCounters & { deferred?: number } = {
    processed: 0,
    duplicates: 0,
    pending: 0,
    requiresReview: 0,
    failed: 0,
  }

  const now = options.now ?? new Date()
  for (const event of events) {
    if (options.onlyDue && event.nextRetryAt && event.nextRetryAt.getTime() > now.getTime()) {
      // Not due: leave it alone. Reported so a caller holding a marker knows work is still owed.
      counters.deferred = (counters.deferred ?? 0) + 1
      continue
    }
    incrementCounter(counters, await processMintsoftBookedInEvent(event.id))
  }

  return counters
}

export async function sweepUnprocessedMintsoftBookedInEvents(
  options: SweepUnprocessedMintsoftBookedInEventsOptions = {},
): Promise<ProcessMintsoftBookedInEventsResult> {
  const now = new Date()
  const events = await db.wmsInboundReceiptEvent.findMany({
    where: buildMintsoftWebhookSweepWhere(now),
    orderBy: { receivedAt: 'asc' },
    select: {
      id: true,
    },
    take: options.pageSize ?? getMintsoftWebhookSweeperPageSize(options.env),
  })

  const counters = {
    attempted: events.length,
    processed: 0,
    duplicates: 0,
    pending: 0,
    requiresReview: 0,
    failed: 0,
  }

  for (const event of events) {
    incrementCounter(counters, await processMintsoftBookedInEvent(event.id, {
      fetchRemoteAsn: options.fetchRemoteAsn,
      approveReview: options.approveReview,
    }))
  }

  return counters
}
