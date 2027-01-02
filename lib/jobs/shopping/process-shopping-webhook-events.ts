import {
  getWcWebhookMaxAttempts,
  getWcWebhookProcessPageSize,
  getWcWebhookStaleProcessingMs,
  nextWcWebhookRetryAt,
  normalizeWcWebhookError,
  type ShoppingWebhookEventConnector,
  type ShoppingWebhookEventRepository,
  type ShoppingWebhookEventRow,
} from '@/lib/connectors/shopping-webhook-inbox'
import type { ShoppingWebhookResource } from '@/lib/shopping'
import { describeUpstreamBody } from '@/lib/observability/upstream-body'

export type ProcessShoppingWebhookEventResult =
  | { status: 'processed'; eventId: string }
  | { status: 'failed'; eventId: string; error: string; nextAttemptAt: Date }
  | { status: 'dead_letter'; eventId: string; error: string }
  | { status: 'skipped'; eventId: string; reason: string }

export type ProcessPendingShoppingWebhookEventsResult = {
  attempted: number
  processed: number
  failed: number
  deadLettered: number
  skipped: number
}

export type ShoppingWebhookProcessorOptions = {
  connector: ShoppingWebhookEventConnector
  connectorLabel: string
  logPrefix: string
  repository: ShoppingWebhookEventRepository
  processPayload: (input: {
    resource: ShoppingWebhookResource
    topic: string | null
    externalEventId: string | null
    payload: unknown
    /**
     * What the delivery said about the store that sent it, recorded at RECEIPT (o3d-wgl6).
     * Passed to the connector handler on EVERY attempt, including retries — that is the whole
     * point: the payload is frozen, so only the sending store's own identity, captured with it,
     * can tell a retry that the store it describes is no longer the one we are bound to.
     */
    originAttestation: string
    /** When the delivery was received. */
    receivedAt: Date
  }) => Promise<Response>
  now?: Date
  staleProcessingBefore?: Date
  env?: Record<string, string | undefined>
}

export type PendingShoppingWebhookProcessorOptions = ShoppingWebhookProcessorOptions & {
  pageSize?: number
}

class ShoppingWebhookProcessingError extends Error {
  constructor(message: string, readonly retryable: boolean) {
    super(message)
    this.name = 'ShoppingWebhookProcessingError'
  }
}

const SHOPPING_WEBHOOK_RESOURCES = new Set<ShoppingWebhookResource>(['orders', 'products', 'refunds'])

function isShoppingWebhookResource(resource: string): resource is ShoppingWebhookResource {
  return SHOPPING_WEBHOOK_RESOURCES.has(resource as ShoppingWebhookResource)
}

function assertProcessableEvent(
  row: ShoppingWebhookEventRow,
  connector: ShoppingWebhookEventConnector,
  connectorLabel: string,
): asserts row is ShoppingWebhookEventRow & { resource: ShoppingWebhookResource } {
  if (row.connector !== connector) {
    throw new ShoppingWebhookProcessingError(`Unsupported shopping webhook connector: ${row.connector}`, false)
  }
  if (!isShoppingWebhookResource(row.resource)) {
    throw new ShoppingWebhookProcessingError(`Unsupported ${connectorLabel} webhook resource: ${row.resource}`, false)
  }
}

/**
 * Exported so a test can ask THIS rule whether a delivery will be sent again, rather than restate
 * it (o3d-batch-ret r14). "The order is redelivered" is the whole claim behind refusing to ACK a
 * refusal that was not written down, and a test that hard-codes `=== 500` proves nothing about it.
 */
export function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500
}

async function assertSuccessfulResponse(response: Response, connectorLabel: string): Promise<void> {
  if (response.status < 400) return

  let errorBody: unknown
  try {
    errorBody = await response.json()
  } catch {
    errorBody = await response.text().catch(() => '')
  }
  throw new ShoppingWebhookProcessingError(
    `${connectorLabel} webhook processing returned HTTP ${response.status}: ${describeUpstreamBody(errorBody) || '(empty body)'}`,
    isRetryableHttpStatus(response.status),
  )
}

function isRetryableProcessingError(error: unknown): boolean {
  if (error instanceof ShoppingWebhookProcessingError) return error.retryable
  return true
}

function nextRetryAt(input: {
  attempts: number
  now: Date
  eventId: string
}) {
  // maxAttempts counts total claims. Since claimEvent post-increments attempts,
  // attempt 1 gets the first retry delay and attempt N dead-letters when N
  // reaches the configured maximum.
  return nextWcWebhookRetryAt({
    attempts: input.attempts,
    now: input.now,
    eventId: input.eventId,
  })
}

export async function processShoppingWebhookEvent(
  eventId: string,
  options: ShoppingWebhookProcessorOptions,
): Promise<ProcessShoppingWebhookEventResult> {
  const now = options.now ?? new Date()
  const staleProcessingBefore = options.staleProcessingBefore
    ?? new Date(now.getTime() - getWcWebhookStaleProcessingMs(options.env))
  const claimed = await options.repository.claimEvent(eventId, now, staleProcessingBefore)
  if (!claimed) return { status: 'skipped', eventId, reason: 'not_due_or_already_processed' }

  try {
    assertProcessableEvent(claimed, options.connector, options.connectorLabel)
    const response = await options.processPayload({
      resource: claimed.resource,
      topic: claimed.topic,
      externalEventId: claimed.externalEventId,
      payload: claimed.payloadJson,
      originAttestation: claimed.originAttestation,
      receivedAt: claimed.receivedAt,
    })
    await assertSuccessfulResponse(response, options.connectorLabel)
    if (!(await options.repository.markProcessed(claimed.id, now, claimed.claimGeneration))) {
      return staleClaim(options, claimed, 'processed')
    }
    return { status: 'processed', eventId: claimed.id }
  } catch (error) {
    const message = normalizeWcWebhookError(error)
    const maxAttempts = getWcWebhookMaxAttempts(options.env)
    if (!isRetryableProcessingError(error) || claimed.attempts >= maxAttempts) {
      if (!(await options.repository.markDeadLetter({ id: claimed.id, now, error: message, claimGeneration: claimed.claimGeneration }))) {
        return staleClaim(options, claimed, 'dead_letter')
      }
      console.warn(`${options.logPrefix} event dead-lettered`, {
        eventId: claimed.id,
        attempts: claimed.attempts,
        retryable: isRetryableProcessingError(error),
      })
      return { status: 'dead_letter', eventId: claimed.id, error: message }
    }

    const nextAttemptAt = nextRetryAt({ attempts: claimed.attempts, now, eventId: claimed.id })
    if (!(await options.repository.markFailed({
      id: claimed.id,
      now,
      error: message,
      nextAttemptAt,
      claimGeneration: claimed.claimGeneration,
    }))) {
      return staleClaim(options, claimed, 'failed')
    }
    console.warn(`${options.logPrefix} event processing failed`, {
      eventId: claimed.id,
      attempts: claimed.attempts,
      nextAttemptAt: nextAttemptAt.toISOString(),
    })
    return { status: 'failed', eventId: claimed.id, error: message, nextAttemptAt }
  }
}

/**
 * This worker's claim was lost while it was working (it expired and the row was claimed again, or
 * dead-lettered, or replayed): its result is DISCARDED and the row is left exactly as the newer
 * state made it. Logged, because the side effects of the work may already have happened; the
 * import paths are idempotent by external id, which is what makes the newer claim's rerun safe.
 */
async function staleClaim(
  options: ShoppingWebhookProcessorOptions,
  claimed: ShoppingWebhookEventRow,
  wouldHaveRecorded: 'processed' | 'failed' | 'dead_letter',
): Promise<ProcessShoppingWebhookEventResult> {
  console.warn(`${options.logPrefix} stale claim: result discarded`, {
    eventId: claimed.id,
    claimGeneration: claimed.claimGeneration,
    wouldHaveRecorded,
  })
  try {
    const { logActivity } = await import('@/lib/activity-log')
    await logActivity({
      entityType: 'SYNC',
      entityId: claimed.id,
      tag: 'sync',
      action: 'shopping_webhook_stale_claim',
      level: 'WARNING',
      description: `A ${options.connectorLabel} webhook worker finished after its claim had expired and been taken over `
        + `(it would have recorded: ${wouldHaveRecorded}). Its result was discarded and the row was left as the newer `
        + 'claim, dead-letter or replay made it.',
      metadata: { eventId: claimed.id, claimGeneration: claimed.claimGeneration, wouldHaveRecorded },
      resolveUser: false,
    })
  } catch (e) {
    console.error(`${options.logPrefix} failed to log a stale claim`, e)
  }
  return { status: 'skipped', eventId: claimed.id, reason: 'claim_lost' }
}

export async function processPendingShoppingWebhookEvents(
  options: PendingShoppingWebhookProcessorOptions,
): Promise<ProcessPendingShoppingWebhookEventsResult> {
  const now = options.now ?? new Date()
  const staleProcessingBefore = options.staleProcessingBefore
    ?? new Date(now.getTime() - getWcWebhookStaleProcessingMs(options.env))
  const pageSize = options.pageSize ?? getWcWebhookProcessPageSize(options.env)
  const events = await options.repository.findDueEvents({
    now,
    staleProcessingBefore,
    take: pageSize,
  })
  const counters: ProcessPendingShoppingWebhookEventsResult = {
    attempted: events.length,
    processed: 0,
    failed: 0,
    deadLettered: 0,
    skipped: 0,
  }

  for (const event of events) {
    try {
      // The claim stamps updatedAt = now and "stale" is measured from it, so `now` must be taken
      // per event: a batch-start stamp makes an event claimed late in a long batch born stale and
      // lets a concurrent drain claim it again while it is still running. An injected clock
      // (options.now) or explicit stale cutoff is honoured unchanged.
      const eventNow = options.now ?? new Date()
      const result = await processShoppingWebhookEvent(event.id, {
        ...options,
        now: eventNow,
        staleProcessingBefore: options.staleProcessingBefore
          ?? new Date(eventNow.getTime() - getWcWebhookStaleProcessingMs(options.env)),
      })
      if (result.status === 'processed') counters.processed += 1
      else if (result.status === 'failed') counters.failed += 1
      else if (result.status === 'dead_letter') counters.deadLettered += 1
      else counters.skipped += 1
    } catch (error) {
      counters.failed += 1
      console.warn(`${options.logPrefix} event processing crashed`, {
        eventId: event.id,
        error: normalizeWcWebhookError(error),
      })
    }
  }

  console.info(`${options.logPrefix} tick complete`, counters)
  return counters
}
